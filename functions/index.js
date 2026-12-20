const crypto = require("node:crypto");
const { onCall, HttpsError } = require("firebase-functions/v2/https");
const { defineSecret } = require("firebase-functions/params");
const { initializeApp } = require("firebase-admin/app");
const { getFirestore, FieldValue, Timestamp } = require("firebase-admin/firestore");

const REGION = "europe-west1";
const DATABASE_ID = "ai-studio-android-wsplnali-068c9943-f9d4-430b-8500-3c4f742da8a6";
const INVITE_TTL_MS = 60 * 60 * 1000;
const SMS_CODE_TTL_MS = 15 * 60 * 1000;
const APPROVAL_WINDOW_MS = 24 * 60 * 60 * 1000;
const MAX_PENDING_INVITES = 10;
const MAX_CONTACTS = 50;
const MAX_CODE_ATTEMPTS_PER_WINDOW = 8;
const CODE_RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const app = initializeApp();
const db = getFirestore(app, DATABASE_ID);
// `invoker: "public"` makes sure Cloud Run's IAM layer allows the callable
// client SDK to reach the function; without it, some projects/org policies
// leave newly created 2nd-gen functions without a public invoker binding,
// which surfaces to the Android client as UNAUTHENTICATED before auth is
// even checked inside the function.
const opts = { region: REGION, invoker: "public" };
const RESEND_API_KEY = defineSecret("RESEND_API_KEY");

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

// Creates the mutual contact-group membership between two users inside a
// transaction. Used both when the inviter approves a pending request and
// when an email invite is auto-accepted (the inviter already targeted a
// specific recipient by sending the email, so no separate approval needed).
// List access is tied to the group: becoming contacts also grants each side
// access to the other's existing (non-deleted) shared lists.
async function finalizeContact(tx, inviterUid, requesterUid) {
  const contacts = await tx.get(
    db.collection("groups").doc(inviterUid).collection("members").limit(MAX_CONTACTS)
  );
  if (contacts.size >= MAX_CONTACTS) {
    throw new HttpsError("resource-exhausted", "Osiągnięto limit kontaktów.");
  }

  const [inviterLists, requesterLists] = await Promise.all([
    tx.get(db.collection("lists").where("ownerUid", "==", inviterUid)),
    tx.get(db.collection("lists").where("ownerUid", "==", requesterUid)),
  ]);
  // Check which memberships already exist first (all reads must happen before
  // writes in a transaction) so an existing custom list name isn't clobbered.
  const shareGrants = await Promise.all([
    ...inviterLists.docs.map(async (listDoc) => ({
      targetUid: requesterUid,
      listDoc,
      alreadyMember: (
        await tx.get(db.collection("users").doc(requesterUid).collection("memberships").doc(listDoc.id))
      ).exists,
    })),
    ...requesterLists.docs.map(async (listDoc) => ({
      targetUid: inviterUid,
      listDoc,
      alreadyMember: (
        await tx.get(db.collection("users").doc(inviterUid).collection("memberships").doc(listDoc.id))
      ).exists,
    })),
  ]);

  const inviterName = await displayName(tx, inviterUid);
  const requesterName = await displayName(tx, requesterUid);
  const joinedAt = FieldValue.serverTimestamp();

  tx.set(db.collection("groups").doc(inviterUid), { ownerUid: inviterUid }, { merge: true });
  tx.set(db.collection("groups").doc(requesterUid), { ownerUid: requesterUid }, { merge: true });
  tx.set(memberRef(inviterUid, requesterUid), { displayName: requesterName, addedAt: joinedAt });
  tx.set(memberRef(requesterUid, inviterUid), { displayName: inviterName, addedAt: joinedAt });

  for (const grant of shareGrants) {
    if (grant.alreadyMember) continue;
    tx.set(
      db.collection("users").doc(grant.targetUid).collection("memberships").doc(grant.listDoc.id),
      {
        code: grant.listDoc.id,
        customName: grant.listDoc.get("name"),
        joinedAt,
        updatedAt: joinedAt,
      }
    );
  }
  return { inviterName, requesterName };
}

async function assertPendingInviteQuota(uid, now) {
  const pending = await db.collection("invites")
    .where("createdBy", "==", uid)
    .where("status", "==", "pending")
    .limit(MAX_PENDING_INVITES + 1)
    .get();
  const active = pending.docs.filter((d) => d.get("expiresAt").toMillis() > now);
  if (active.length >= MAX_PENDING_INVITES) {
    throw new HttpsError("resource-exhausted", "Zbyt wiele aktywnych zaproszeń. Spróbuj później.");
  }
}

// Guards against brute-forcing low-entropy 6-digit SMS codes: each authenticated
// user is limited to a handful of accept attempts per rolling window.
async function assertCodeAttemptQuota(uid) {
  const ref = db.collection("rateLimits").doc(uid);
  const now = Date.now();
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    let count = 0;
    let windowStart = now;
    if (snap.exists) {
      windowStart = snap.get("windowStart") ?? now;
      count = snap.get("count") ?? 0;
      if (now - windowStart > CODE_RATE_LIMIT_WINDOW_MS) {
        count = 0;
        windowStart = now;
      }
    }
    if (count >= MAX_CODE_ATTEMPTS_PER_WINDOW) {
      throw new HttpsError("resource-exhausted", "Zbyt wiele prób. Spróbuj ponownie za kilkanaście minut.");
    }
    tx.set(ref, { count: count + 1, windowStart }, { merge: true });
  });
}

async function sendInviteEmail(email, token, inviterName) {
  const link = `muna://invite/${token}`;
  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${RESEND_API_KEY.value()}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from: "Muna <onboarding@resend.dev>",
      to: [email],
      subject: `${inviterName} zaprasza Cię do Muny`,
      html:
        `<p><b>${inviterName}</b> zaprasza Cię do wspólnej listy w aplikacji Muna.</p>` +
        `<p><a href="${link}">Kliknij, aby dołączyć w aplikacji</a></p>` +
        `<p>Jeśli link się nie otworzy, wklej ten kod w aplikacji Muna, w sekcji „Dołącz kodem”:</p>` +
        `<p style="font-size:18px;font-weight:bold;">${token}</p>` +
        `<p>Zaproszenie jest ważne przez godzinę od wysłania.</p>`,
    }),
  });
  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new HttpsError("internal", `Nie udało się wysłać e-maila (${response.status}). ${body}`.slice(0, 300));
  }
}

exports.createInvite = onCall(opts, async (request) => {
  const uid = requireUser(request);
  const now = Date.now();
  await assertPendingInviteQuota(uid, now);

  const token = crypto.randomBytes(32).toString("base64url");
  const expiresAt = Timestamp.fromMillis(now + INVITE_TTL_MS);

  await db.runTransaction(async (tx) => {
    const name = await displayName(tx, uid);
    tx.set(db.collection("invites").doc(hashToken(token)), {
      createdBy: uid,
      createdByName: name,
      status: "pending",
      kind: "link",
      createdAt: FieldValue.serverTimestamp(),
      expiresAt,
    });
  });

  return { token, expiresAtMillis: expiresAt.toMillis() };
});

// Email gateway: creates an invite token (same store as createInvite) and emails
// a deep link (muna://invite/<token>) via Resend. Requires the RESEND_API_KEY
// secret to be configured: `firebase functions:secrets:set RESEND_API_KEY`.
// Note: without a verified sending domain on Resend, the sandbox sender
// "onboarding@resend.dev" can only deliver to the email address of the Resend
// account owner — verify a domain in Resend to send to arbitrary recipients.
exports.createEmailInvite = onCall({ ...opts, secrets: [RESEND_API_KEY] }, async (request) => {
  const uid = requireUser(request);
  const email = String(request.data?.email ?? "").trim();
  if (!EMAIL_RE.test(email) || email.length > 254) {
    throw new HttpsError("invalid-argument", "Podaj prawidłowy adres e-mail.");
  }
  const now = Date.now();
  await assertPendingInviteQuota(uid, now);

  const token = crypto.randomBytes(32).toString("base64url");
  const expiresAt = Timestamp.fromMillis(now + INVITE_TTL_MS);
  let inviterName = "Użytkownik";

  await db.runTransaction(async (tx) => {
    inviterName = await displayName(tx, uid);
    tx.set(db.collection("invites").doc(hashToken(token)), {
      createdBy: uid,
      createdByName: inviterName,
      status: "pending",
      kind: "email",
      recipientEmail: email,
      createdAt: FieldValue.serverTimestamp(),
      expiresAt,
    });
  });

  await sendInviteEmail(email, token, inviterName);
  return { ok: true, expiresAtMillis: expiresAt.toMillis() };
});

// SMS flow: generates a short-lived 6-digit code. The client shows it and lets
// the user share it via the OS share sheet (no SEND_SMS permission, no
// automatic sending) — the recipient types it back in to accept the invite.
exports.createSmsCode = onCall(opts, async (request) => {
  const uid = requireUser(request);
  const now = Date.now();
  await assertPendingInviteQuota(uid, now);

  const code = crypto.randomInt(0, 1_000_000).toString().padStart(6, "0");
  const expiresAt = Timestamp.fromMillis(now + SMS_CODE_TTL_MS);

  await db.runTransaction(async (tx) => {
    const name = await displayName(tx, uid);
    tx.set(db.collection("invites").doc(hashToken(code)), {
      createdBy: uid,
      createdByName: name,
      status: "pending",
      kind: "sms",
      createdAt: FieldValue.serverTimestamp(),
      expiresAt,
    });
  });

  return { code, expiresAtMillis: expiresAt.toMillis() };
});

const MAX_OWNED_LISTS = 30;

// Creates a new shared list and automatically grants access to it to every
// current contact of the owner (list access is tied to the owner's group) —
// there is no manual "join with code" step anymore.
exports.createSharedList = onCall(opts, async (request) => {
  const uid = requireUser(request);
  const name = String(request.data?.name ?? "").trim().slice(0, 100);

  const owned = await db.collection("lists").where("ownerUid", "==", uid).limit(MAX_OWNED_LISTS + 1).get();
  if (owned.size >= MAX_OWNED_LISTS) {
    throw new HttpsError("resource-exhausted", "Osiągnięto limit list.");
  }

  let code = null;
  for (let attempt = 0; attempt < 10; attempt++) {
    const candidate = crypto.randomInt(100_000, 1_000_000).toString();
    const existing = await db.collection("lists").doc(candidate).get();
    if (!existing.exists) {
      code = candidate;
      break;
    }
  }
  if (!code) {
    throw new HttpsError("internal", "Nie udało się wygenerować kodu listy. Spróbuj ponownie.");
  }
  const cleanName = name || `Wspólna Lista ${code}`;
  const now = FieldValue.serverTimestamp();

  const members = await db.collection("groups").doc(uid).collection("members").get();

  const batch = db.batch();
  batch.set(db.collection("lists").doc(code), {
    code,
    name: cleanName,
    ownerUid: uid,
    createdAt: now,
  });
  batch.set(db.collection("users").doc(uid).collection("memberships").doc(code), {
    code,
    customName: cleanName,
    joinedAt: now,
    updatedAt: now,
  });
  for (const member of members.docs) {
    batch.set(db.collection("users").doc(member.id).collection("memberships").doc(code), {
      code,
      customName: cleanName,
      joinedAt: now,
      updatedAt: now,
    });
  }
  await batch.commit();

  return { code };
});

exports.acceptInvite = onCall(opts, async (request) => {
  const uid = requireUser(request);
  const raw = String(request.data?.token ?? "").trim();
  const isSmsCode = /^\d{6}$/.test(raw);
  if (!isSmsCode && (raw.length < 20 || raw.length > 128)) {
    throw new HttpsError("failed-precondition", INVALID_INVITE);
  }
  // 6-digit codes have low entropy, so rate-limit accept attempts per caller
  // before even looking the code up.
  if (isSmsCode) {
    await assertCodeAttemptQuota(uid);
  }
  const ref = db.collection("invites").doc(hashToken(raw));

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
    // Email invites are already targeted at a specific recipient (the inviter
    // chose the address and sent it), so clicking the link finalizes the
    // contact immediately — no separate owner-approval step. Generic link
    // invites and SMS codes are "undirected" (anyone holding them can use
    // them), so those still go through the awaiting_approval/respondToRequest
    // flow for the inviter to confirm.
    if (snap.get("kind") === "email") {
      const { inviterName } = await finalizeContact(tx, inviterUid, uid);
      tx.update(ref, {
        status: "approved",
        requesterUid: uid,
        resolvedAt: FieldValue.serverTimestamp(),
      });
      return { inviterName, autoApproved: true };
    }
    const requesterName = await displayName(tx, uid);
    tx.update(ref, {
      status: "awaiting_approval",
      requesterUid: uid,
      requesterName,
      requestedAt: FieldValue.serverTimestamp(),
    });
    return { inviterName: snap.get("createdByName"), autoApproved: false };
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

    await finalizeContact(tx, uid, requesterUid);
    tx.update(ref, { status: "approved", resolvedAt: FieldValue.serverTimestamp() });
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
