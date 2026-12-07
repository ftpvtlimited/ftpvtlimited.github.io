/// Where a backed-up drive lives, and how it is taken away again.
///
/// Layout, under the account's own private document (`firebase/firestore.rules`
/// is the enforcement; this is the intent):
///
/// * `users/{uid}/trips/{tripId}` — the summary, plus `chunkCount` and
///   `pointCount` so a restore knows what to expect before it reads anything.
/// * `users/{uid}/trips/{tripId}/chunks/{n}` — the point trace, gzipped, in
///   slices. See `trip_chunks.dart` for why it cannot be one document.
///
/// Owner-only, both levels. A drive is the most private thing this app holds:
/// it is where somebody was, minute by minute, and nothing about a leaderboard
/// or a referral needs it. `docs/decisions-accounts-sync.md` §2 is the split
/// and §6 is the deletion order.
library;

import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:flutter/foundation.dart';

import '../../domain/models/trip.dart';
import '../trip_json.dart';
import 'trip_chunks.dart';

/// What a drive's summary document says about its trace, without reading it.
@immutable
class CloudTripHeader {
  const CloudTripHeader({
    required this.tripId,
    required this.pointCount,
    required this.chunkCount,
    this.uploadedAt,
  });

  final String tripId;
  final int pointCount;
  final int chunkCount;
  final DateTime? uploadedAt;

  /// Whether this header is internally consistent: does its [chunkCount]
  /// match the number of chunks its [pointCount] needs.
  ///
  /// This is the **only** damage a listing can detect, and the limit is worth
  /// being plain about: a header cannot prove its chunks exist without reading
  /// them, which would cost a read per chunk of every drive on every pass. A
  /// trace that is actually missing is caught at download, where the chunks
  /// are counted against this number and a shortfall is an
  /// [IncompleteTrace].
  bool get isCoherent => chunkCount == TripChunks.chunkCountFor(pointCount);
}

abstract class CloudTripStore {
  /// Every drive this account has backed up, newest first where the store can
  /// tell. Headers only: listing a history must not pull down its routes.
  Future<List<CloudTripHeader>> listTrips(String uid);

  /// Writes [trip] whole: the summary, then its chunks. Overwrites a drive
  /// already there, because a chunk's id is its index and an upload of the
  /// same drive therefore lands on the same documents.
  Future<void> upload(String uid, Trip trip);

  /// Reads one drive back, trace and all. Null when the summary is missing.
  ///
  /// Throws [IncompleteTrace] when the chunks do not form a complete run —
  /// see `trip_chunks.dart` for why that is refused rather than patched.
  Future<Trip?> download(String uid, String tripId);

  /// Removes one drive and its chunks.
  Future<void> remove(String uid, String tripId);

  /// Removes every drive and every chunk this account has backed up.
  ///
  /// Step 1 of the deletion order in §6, and it has to be first: once
  /// `users/{uid}` is gone the rules deny everything beneath it, so a purge
  /// afterwards could never finish.
  Future<void> purge(String uid);
}

class FirestoreCloudTripStore implements CloudTripStore {
  FirestoreCloudTripStore({FirebaseFirestore? firestore})
    : _db = firestore ?? FirebaseFirestore.instance;

  final FirebaseFirestore _db;

  static const String usersCollection = 'users';
  static const String tripsCollection = 'trips';
  static const String chunksCollection = 'chunks';

  /// How many documents one batch may carry. Firestore's own cap is 500; the
  /// margin is for the summary write that goes in the same batch.
  static const int batchLimit = 400;

  CollectionReference<Map<String, dynamic>> _trips(String uid) =>
      _db.collection(usersCollection).doc(uid).collection(tripsCollection);

  DocumentReference<Map<String, dynamic>> _trip(String uid, String tripId) =>
      _trips(uid).doc(tripId);

  CollectionReference<Map<String, dynamic>> _chunks(
    String uid,
    String tripId,
  ) => _trip(uid, tripId).collection(chunksCollection);

  @override
  Future<List<CloudTripHeader>> listTrips(String uid) async {
    final snap = await _trips(uid).get();
    final headers = [
      for (final doc in snap.docs) _headerFrom(doc.id, doc.data()),
    ];
    // Newest first. A drive whose `uploadedAt` has not resolved yet — the
    // server timestamp is pending on the writer's own snapshot — falls back
    // to its id, so the order is at least stable rather than arbitrary.
    headers.sort((a, b) {
      final left = a.uploadedAt;
      final right = b.uploadedAt;
      if (left == null || right == null) return a.tripId.compareTo(b.tripId);
      return right.compareTo(left);
    });
    return headers;
  }

  @override
  Future<void> upload(String uid, Trip trip) async {
    final chunks = TripChunks.encode(trip.points);

    // The chunks first, then the summary. A reader that finds a summary is
    // entitled to expect the trace to be there, so the summary is what makes
    // a drive *visible* — and it is written last, which turns an interrupted
    // upload into a drive that is simply not backed up yet rather than one
    // that claims a trace it cannot produce.
    for (var start = 0; start < chunks.length; start += batchLimit) {
      final end = (start + batchLimit).clamp(0, chunks.length);
      final batch = _db.batch();
      for (final chunk in chunks.sublist(start, end)) {
        batch.set(_chunks(uid, trip.id).doc('${chunk.index}'), chunk.toMap());
      }
      await batch.commit();
    }

    await _trip(uid, trip.id).set({
      ...TripJson.summaryTo(trip),
      'pointCount': trip.points.length,
      'chunkCount': chunks.length,
      'uploadedAt': FieldValue.serverTimestamp(),
    });
  }

  @override
  Future<Trip?> download(String uid, String tripId) async {
    final summary = await _trip(uid, tripId).get();
    final data = summary.data();
    if (!summary.exists || data == null) return null;

    final chunkSnap = await _chunks(uid, tripId).get();
    final chunks = [
      for (final doc in chunkSnap.docs) TripChunk.fromMap(doc.data()),
    ];

    final header = _headerFrom(tripId, data);
    if (chunks.length != header.chunkCount) {
      // The header says how many there should be. Fewer means an upload that
      // did not finish, or a delete that did not; either way this is not a
      // drive to hand to the store, and `IncompleteTrace` is the same answer
      // the codec gives for a hole in the middle.
      throw IncompleteTrace(expected: header.chunkCount, found: chunks.length);
    }

    return TripJson.tripFrom(data, points: TripChunks.decode(chunks));
  }

  @override
  Future<void> remove(String uid, String tripId) async {
    // Keep the summary discoverable until all route points are removed.
    // A retry can then find the trip and finish deleting any remaining chunks.
    await _deleteChunks(uid, tripId);
    await _trip(uid, tripId).delete();
  }

  @override
  Future<void> purge(String uid) async {
    final snap = await _trips(uid).get();
    for (final doc in snap.docs) {
      await remove(uid, doc.id);
    }
  }

  Future<void> _deleteChunks(String uid, String tripId) async {
    final snap = await _chunks(uid, tripId).get();
    for (var start = 0; start < snap.docs.length; start += batchLimit) {
      final end = (start + batchLimit).clamp(0, snap.docs.length);
      final batch = _db.batch();
      for (final doc in snap.docs.sublist(start, end)) {
        batch.delete(doc.reference);
      }
      await batch.commit();
    }
  }

  static CloudTripHeader _headerFrom(String id, Map<String, dynamic> data) {
    final uploadedAt = data['uploadedAt'];
    return CloudTripHeader(
      tripId: id,
      pointCount: (data['pointCount'] as num?)?.toInt() ?? 0,
      chunkCount: (data['chunkCount'] as num?)?.toInt() ?? 0,
      uploadedAt: uploadedAt is Timestamp ? uploadedAt.toDate() : null,
    );
  }
}

/// The store for a build with no Firebase, and for every widget test.
///
/// Answers "nothing is backed up" to every question and accepts no writes,
/// which is the truthful state rather than a failure: a build without
/// Firebase has no cloud to sync with.
class UnavailableCloudTripStore implements CloudTripStore {
  const UnavailableCloudTripStore();

  @override
  Future<List<CloudTripHeader>> listTrips(String uid) async =>
      const <CloudTripHeader>[];

  @override
  Future<void> upload(String uid, Trip trip) async {}

  @override
  Future<Trip?> download(String uid, String tripId) async => null;

  @override
  Future<void> remove(String uid, String tripId) async {}

  @override
  Future<void> purge(String uid) async {}
}
