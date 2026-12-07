/**
 * TripRank server side — referral.
 *
 * ## This is not deployed, and may not be deployable
 *
 * Cloud Functions requires the Firebase **Blaze** plan. As of this commit
 * Blaze is *not confirmed available* on project `lookme-7cb26`, so this code
 * is written, reviewed and committed, and it is **not** running. That is
 * recorded as deployment gate G1 in `docs/decisions-referral.md` §9.
 *
 * The app is built for that: with nothing here deployed, a request lands on
 * the queue and stays there, `referrals/{uid}` never gains a claim state, and
 * `ReferralService.stage` reports `awaitingServer` — which the referral screen
 * draws as "Recorded. The server has not confirmed it yet, and no free days
 * are given until it does." **No Pro is ever granted on the device's own
 * word** (AC-REF-12). Nothing about the app breaks; the reward half simply
 * does not happen, visibly.
 *
 * ## What it does
 *
 * One Firestore trigger on the append-only request queue, and one on account
 * deletion. Everything here runs with the Admin SDK, which bypasses the
 * security rules — which is exactly why the rules can forbid the client from
 * writing any of the documents below.
 *
 * Every number comes from RULES, which is `lib/domain/referral/
 * referral_rules.dart` written out in JavaScript. The two have to be edited
 * together, and the decisions doc says so.
 */

'use strict';

const {onDocumentCreated, onDocumentDeleted} = require(
  'firebase-functions/v2/firestore',
);
const {setGlobalOptions} = require('firebase-functions/v2');
const admin = require('firebase-admin');

// Guarded: `src/index.ts` initialises too, and whichever module the CommonJS
// requires reach first must win rather than throw "app already exists".
if (admin.apps.length === 0) {
  admin.initializeApp();
}
const db = admin.firestore();

// Keep the cost of a feature that pays out free days bounded and boring.
setGlobalOptions({maxInstances: 5, region: 'us-central1'});

/**
 * The payout rule. Mirrors `ReferralRules.defaults` and
 * `ReferralRules.qualifyingDrive` exactly — see the file header.
 */
const RULES = {
  daysPerReferral: 7,
  lifetimeDayCap: 42,
  periodDayCap: 14,
  periodDays: 30,
  // TripValidity with the distance raised to 10 km. The duration floor and
  // the "was driving" exclusion are the app's existing AC-TRIP-04 rule.
  minDistanceM: 10000,
  minDurationS: 120,
  // 10 km at the recorder's 200 ms sampling cannot be forty fixes. A summary
  // claiming otherwise did not come from a recording.
  minPointCount: 60,
  // 10 km in under four minutes is 150 km/h average. Not a drive this app
  // scores, and not one it pays for.
  minPlausibleDurationS: 240,
};

const MS_PER_DAY = 24 * 60 * 60 * 1000;

/** Rejects the request, with a reason the app shows verbatim. */
async function reject(uid, reason) {
  await db.collection('referrals').doc(uid).set(
    {claimState: 'rejected', claimReason: reason, resolvedAt: now()},
    {merge: true},
  );
}

function now() {
  return admin.firestore.FieldValue.serverTimestamp();
}

/**
 * Whether a drive summary is one this app would have produced and would
 * rank. The same two gates the phone applies in `ReferralRules.failureFor`,
 * re-applied here because the phone's verdict authorises nothing
 * (AC-FAIR-01, and `FairnessValidator`'s own doc comment).
 *
 * **The honest limit.** The server cannot prove the drive happened: free
 * accounts do not sync their trips (`docs/decisions-accounts-sync.md` §5), so
 * there is no point trace here to check and there never was one to check
 * against. What this does is make a forged claim cost a plausible summary and
 * the elapsed time to go with it, and the caps bound what a forgery is worth.
 * Firebase App Check with Play Integrity is the real answer and it is
 * deployment gate G3.
 */
function driveQualifies(drive, accountCreatedAtMs) {
  if (!drive) return 'no drive summary was sent';
  if (drive.hadMockLocation === true) {
    return 'the drive was recorded with a mock location provider';
  }
  if (drive.fairnessAccepted === false) {
    return 'the drive did not pass the fairness checks';
  }
  if (!(drive.distanceM >= RULES.minDistanceM)) {
    return `the drive was under ${RULES.minDistanceM / 1000} km`;
  }
  if (!(drive.durationS >= RULES.minDurationS)) {
    return 'the drive was under the minimum duration';
  }
  if (!(drive.durationS >= RULES.minPlausibleDurationS)) {
    return 'the drive covered that distance faster than a car does';
  }
  if (!(drive.pointCount >= RULES.minPointCount)) {
    return 'the drive has too few recorded fixes to be a recording';
  }
  const startedAt = drive.startedAt && drive.startedAt.toMillis
    ? drive.startedAt.toMillis()
    : 0;
  // A drive that started before the account existed is somebody's history,
  // not the qualifying drive they were asked for.
  if (accountCreatedAtMs && startedAt && startedAt < accountCreatedAtMs) {
    return 'the drive predates the account that claimed the code';
  }
  return null;
}

/** The rolling-period key the per-period cap is counted in. */
function periodKeyFor(ms) {
  return Math.floor(ms / (RULES.periodDays * MS_PER_DAY));
}

/**
 * Credits `referrerUid` with one referral's worth of days, inside both caps.
 *
 * Days go into `daysBalance` and **do not start running**. Starting them is a
 * separate request, which the app only offers when Play is not already paying
 * — that is the whole of the no-stacking rule (AC-REF-11) and it is why this
 * function never writes `proUntil`.
 */
async function credit(referrerUid, nowMs) {
  const ref = db.collection('entitlements').doc(referrerUid);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const data = snap.exists ? snap.data() : {};
    const lifetime = data.daysGrantedLifetime || 0;
    const key = periodKeyFor(nowMs);
    const inPeriod = data.periodKey === key ? data.daysGrantedInPeriod || 0 : 0;

    const headroom = Math.min(
      RULES.lifetimeDayCap - lifetime,
      RULES.periodDayCap - inPeriod,
    );
    const days = Math.max(0, Math.min(RULES.daysPerReferral, headroom));
    if (days === 0) return 0;

    tx.set(
      ref,
      {
        daysBalance: (data.daysBalance || 0) + days,
        daysGrantedLifetime: lifetime + days,
        periodKey: key,
        daysGrantedInPeriod: inPeriod + days,
        lastGrantAt: now(),
        source: 'referral',
        updatedAt: now(),
      },
      {merge: true},
    );
    return days;
  });
}

/** `claim`: this account says it was referred by `code`. */
async function handleClaim(uid, request) {
  const code = request.code;
  const installId = request.installId;
  if (!code || !installId) return reject(uid, 'the request was incomplete');

  const codeSnap = await db.collection('referralCodes').doc(code).get();
  if (!codeSnap.exists) return reject(uid, 'that code does not exist');

  const referrerUid = codeSnap.get('uid');
  // Self-referral, the direct way.
  if (referrerUid === uid) return reject(uid, 'that is your own code');
  // Self-referral, the way that actually gets tried: a second Google account
  // on the same phone. The code was reserved from an install, and so is this
  // claim.
  if (codeSnap.get('installId') === installId) {
    return reject(uid, 'that code was created on this device');
  }

  const alreadyClaimed = await db
    .collection('referrals')
    .doc(uid)
    .get()
    .then((snap) => snap.exists && !!snap.get('claimedCode'));
  if (alreadyClaimed) return reject(uid, 'you have already used a code');

  // One claim per install, ever. The transaction is the point: two accounts
  // claiming from the same install at the same moment must not both win.
  const deviceRef = db.collection('referralDevices').doc(installId);
  const taken = await db.runTransaction(async (tx) => {
    const snap = await tx.get(deviceRef);
    if (snap.exists) return true;
    tx.set(deviceRef, {uid, claimedCode: code, createdAt: now()});
    return false;
  });
  if (taken) {
    return reject(uid, 'a code has already been used on this device');
  }

  await db.collection('referrals').doc(uid).set(
    {
      claimedCode: code,
      claimState: 'pending',
      claimedReferrerUid: referrerUid,
      claimedAt: now(),
      claimReason: admin.firestore.FieldValue.delete(),
    },
    {merge: true},
  );
}

/** `qualified`: the referred user's drive is in. */
async function handleQualified(uid, request, nowMs) {
  const mine = await db.collection('referrals').doc(uid).get();
  if (!mine.exists || mine.get('claimState') !== 'pending') {
    // Nothing to qualify. Not an error and not worth a rejection on screen:
    // the app only sends this while a claim is pending, so arriving here
    // means a retry crossed with a resolution.
    return;
  }
  const referrerUid = mine.get('claimedReferrerUid');
  if (!referrerUid) return reject(uid, 'the claim has no referrer recorded');

  const accountCreatedAt = await db
    .collection('users')
    .doc(uid)
    .get()
    .then((snap) => {
      const value = snap.exists ? snap.get('createdAt') : null;
      return value && value.toMillis ? value.toMillis() : null;
    });

  const failure = driveQualifies(request.drive, accountCreatedAt);
  if (failure) return reject(uid, failure);

  await db.collection('referrals').doc(uid).set(
    {claimState: 'qualified', qualifiedAt: now()},
    {merge: true},
  );

  const days = await credit(referrerUid, nowMs);

  await db.collection('referrals').doc(referrerUid).set(
    {
      qualifiedReferrals: admin.firestore.FieldValue.increment(1),
      updatedAt: now(),
    },
    {merge: true},
  );

  await db.collection('referrals').doc(uid).set(
    {
      claimState: 'rewarded',
      // Zero days is a real outcome — the referrer is capped — and it is said
      // rather than dressed up as a reward.
      claimReason: days === 0
        ? 'your friend has already earned all the free days their account can'
        : admin.firestore.FieldValue.delete(),
      resolvedAt: now(),
    },
    {merge: true},
  );
}

/** `start`: turn banked days into a running window. */
async function handleStart(uid, request, nowMs) {
  const ref = db.collection('entitlements').doc(uid);
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) return;
    const data = snap.data();
    const balance = data.daysBalance || 0;
    if (balance <= 0) return;

    // Extend rather than overlap: a window already running has its end
    // pushed out, so two referrals queue instead of cancelling each other.
    const currentUntil = data.proUntil && data.proUntil.toMillis
      ? data.proUntil.toMillis()
      : 0;
    const from = Math.max(nowMs, currentUntil);
    const until = new Date(from + balance * MS_PER_DAY);

    tx.set(
      ref,
      {
        proUntil: admin.firestore.Timestamp.fromDate(until),
        daysBalance: 0,
        startedAt: now(),
        // What the client said about Play when it asked. Recorded, not
        // trusted: there is no Play Developer API wired into this project,
        // and a client that lies here only spends its own free days behind
        // its own paid subscription. See ReferralRequest.playEntitled.
        startedWhilePlayEntitledReported: request.playEntitled === true,
        source: 'referral',
        updatedAt: now(),
      },
      {merge: true},
    );
  });
}

/**
 * The queue. One document, one decision, and the document is left alone
 * afterwards so the trigger is never re-run by an update of its own making.
 */
exports.onReferralRequest = onDocumentCreated(
  'referralRequests/{uid}/items/{requestId}',
  async (event) => {
    const snap = event.data;
    if (!snap) return;
    const uid = event.params.uid;
    const request = snap.data();
    const nowMs = Date.now();

    try {
      switch (request.type) {
        case 'claim':
          await handleClaim(uid, request);
          break;
        case 'qualified':
          await handleQualified(uid, request, nowMs);
          break;
        case 'start':
          await handleStart(uid, request, nowMs);
          break;
        default:
          // The security rules already restrict `type` to the three above, so
          // this is only reachable if the rules and this file disagree —
          // which is worth a log line rather than a silent return.
          console.warn(`referral: unknown request type ${request.type}`);
      }
    } catch (error) {
      console.error(`referral: request ${event.params.requestId} failed`, error);
      // Deliberately not rethrown. A retry would re-run a handler whose
      // transactions are not all idempotent, and the honest state for the
      // user is the one they can already see: nothing confirmed.
    }
  },
);

/**
 * Account deletion. `AccountService.deleteAccount` removes `users/{uid}`
 * last, so this trigger is the last thing to run — and it needs no change to
 * v1.1's deletion code, which is being written in another branch.
 *
 * Deleting a parent document in Firestore does not delete its subcollections,
 * and v1.1's client-side deletion cannot reach the server-owned referral
 * documents at all. So they are taken apart here.
 */
exports.onAccountDeleted = onDocumentDeleted({document: 'users/{uid}', retry: true}, async (event) => {
  const uid = event.params.uid;
  try {
    const referral = await db.collection('referrals').doc(uid).get();
    const code = referral.exists ? referral.get('code') : null;
    const installId = referral.exists ? referral.get('installId') : null;

    const batch = db.batch();
    if (code) batch.delete(db.collection('referralCodes').doc(code));
    batch.delete(db.collection('referrals').doc(uid));
    batch.delete(db.collection('entitlements').doc(uid));
    batch.delete(db.collection('clockChecks').doc(uid));
    await batch.commit();

    // The install record is **kept** on purpose. It is the one-claim-per-
    // install guard, and deleting an account to free the device up for
    // another claim is precisely the farm this feature has to survive. It
    // carries a uid that no longer exists, which is a dangling reference and
    // nothing more.
    if (installId) {
      console.log(`referral: kept referralDevices/${installId} after delete`);
    }

    const requests = db.collection('referralRequests').doc(uid).collection('items');
    while (true) {
      const page = await requests.limit(200).get();
      if (page.empty) break;
      const queue = db.batch();
      page.docs.forEach((doc) => queue.delete(doc.ref));
      await queue.commit();
    }
  } catch (error) {
    console.error(`referral: cleanup for ${uid} failed`, error);
    throw error;
  }
});
