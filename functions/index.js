const crypto = require("node:crypto");
const { onCall, HttpsError } = require("firebase-functions/v2/https");
const { initializeApp } = require("firebase-admin/app");
const { getFirestore, FieldValue, Timestamp } = require("firebase-admin/firestore");

const REGION = "europe-west1";
const DATABASE_ID = "ai-studio-android-wsplnali-068c9943-f9d4-430b-8500-3c4f742da8a6";
const INVITE_TTL_MS = 60 * 60 * 1000;
const APPROVAL_WINDOW_MS = 24 * 60 * 60 * 1000;
const MAX_PENDING_INVITES = 10;
const MAX_CONTACTS = 50;

const app = initializeApp();
const db = getFirestore(app, DATABASE_ID);
const opts = { region: REGION };

const INVALID_INVITE = "Zaproszenie jest nieprawidłowe lub wygasło.";

function requireUser(request) {
  const auth = request.auth;
  if (!auth) throw new HttpsError("unauthenticated", "Wymagane logowanie.");
  if (auth.token.firebase?.sign_in_provider === "anonymous") {
    throw new HttpsError("permission-denied", "Zaloguj się kontem Google lub e-mail.");
  }
  return auth.uid;
}

function hashToken(token) {
  return crypto.createHash("sha256").update(token, "utf8").digest("hex");
}

async function displayName(tx, uid) {
  const snap = await tx.get(db.collection("users").doc(uid));
  const name = snap.exists ? snap.get("name") : null;
  return (typeof name === "string" && name.trim() ? name.trim() : "Użytkownik").slice(0, 60);
}

const memberRef = (groupUid, contactUid) =>
  db.collection("groups").doc(groupUid).collection("members").doc(contactUid);

exports.createInvite = onCall(opts, async (request) => {
  const uid = requireUser(request);
  const now = Date.now();

  const pending = await db.collection("invites")
    .where("createdBy", "==", uid)
    .where("status", "==", "pending")
    .limit(MAX_PENDING_INVITES + 1)
    .get();
  const active = pending.docs.filter((d) => d.get("expiresAt").toMillis() > now);
  if (active.length >= MAX_PENDING_INVITES) {
    throw new HttpsError("resource-exhausted", "Zbyt wiele aktywnych zaproszeń. Spróbuj później.");
  }

  const token = crypto.randomBytes(32).toString("base64url");
  const expiresAt = Timestamp.fromMillis(now + INVITE_TTL_MS);

  await db.runTransaction(async (tx) => {
    const name = await displayName(tx, uid);
    tx.set(db.collection("invites").doc(hashToken(token)), {
      createdBy: uid,
      createdByName: name,
      status: "pending",
      createdAt: FieldValue.serverTimestamp(),
      expiresAt,
    });
  });

  return { token, expiresAtMillis: expiresAt.toMillis() };
});

exports.acceptInvite = onCall(opts, async (request) => {
  const uid = requireUser(request);
  const token = request.data?.token;
  if (typeof token !== "string" || token.trim().length < 20 || token.length > 128) {
    throw new HttpsError("failed-precondition", INVALID_INVITE);
  }
  const ref = db.collection("invites").doc(hashToken(token.trim()));

  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (
      !snap.exists ||
      snap.get("status") !== "pending" ||
      snap.get("expiresAt").toMillis() <= Date.now()
    ) {
      throw new HttpsError("failed-precondition", INVALID_INVITE);
    }
    const inviterUid = snap.get("createdBy");
    if (inviterUid === uid) {
      throw new HttpsError("failed-precondition", "Nie możesz użyć własnego zaproszenia.");
    }
    const existing = await tx.get(memberRef(inviterUid, uid));
    if (existing.exists) {
      throw new HttpsError("already-exists", "Ten kontakt już istnieje.");
    }
    const requesterName = await displayName(tx, uid);
    tx.update(ref, {
      status: "awaiting_approval",
      requesterUid: uid,
      requesterName,
      requestedAt: FieldValue.serverTimestamp(),
    });
    return { inviterName: snap.get("createdByName") };
  });
});

exports.respondToRequest = onCall(opts, async (request) => {
  const uid = requireUser(request);
  const { inviteId, approve } = request.data ?? {};
  if (typeof inviteId !== "string" || !/^[a-f0-9]{64}$/.test(inviteId) || typeof approve !== "boolean") {
    throw new HttpsError("invalid-argument", "Nieprawidłowe żądanie.");
  }
  const ref = db.collection("invites").doc(inviteId);

  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (
      !snap.exists ||
      snap.get("createdBy") !== uid ||
      snap.get("status") !== "awaiting_approval"
    ) {
      throw new HttpsError("failed-precondition", "Prośba nie jest już aktywna.");
    }
    const requesterUid = snap.get("requesterUid");
    if (!approve) {
      tx.update(ref, { status: "rejected", resolvedAt: FieldValue.serverTimestamp() });
      return;
    }
    if (Date.now() - snap.get("requestedAt").toMillis() > APPROVAL_WINDOW_MS) {
      throw new HttpsError("failed-precondition", "Prośba wygasła.");
    }

    const contacts = await tx.get(
      db.collection("groups").doc(uid).collection("members").limit(MAX_CONTACTS)
    );
    if (contacts.size >= MAX_CONTACTS) {
      throw new HttpsError("resource-exhausted", "Osiągnięto limit kontaktów.");
    }
    const inviterName = await displayName(tx, uid);
    const requesterName = await displayName(tx, requesterUid);
    const joinedAt = FieldValue.serverTimestamp();

    tx.set(db.collection("groups").doc(uid), { ownerUid: uid }, { merge: true });
    tx.set(db.collection("groups").doc(requesterUid), { ownerUid: requesterUid }, { merge: true });
    tx.set(memberRef(uid, requesterUid), { displayName: requesterName, addedAt: joinedAt });
    tx.set(memberRef(requesterUid, uid), { displayName: inviterName, addedAt: joinedAt });
    tx.update(ref, { status: "approved", resolvedAt: joinedAt });
  });

  return { ok: true };
});

exports.removeContact = onCall(opts, async (request) => {
  const uid = requireUser(request);
  const contactUid = request.data?.contactUid;
  if (typeof contactUid !== "string" || !contactUid || contactUid.length > 128 || contactUid === uid) {
    throw new HttpsError("invalid-argument", "Nieprawidłowe żądanie.");
  }
  const batch = db.batch();
  batch.delete(memberRef(uid, contactUid));
  batch.delete(memberRef(contactUid, uid));
  await batch.commit();
  return { ok: true };
});
