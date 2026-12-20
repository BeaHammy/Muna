package com.example.data

import androidx.annotation.Keep
import com.google.firebase.Timestamp
import com.google.firebase.firestore.IgnoreExtraProperties

@Keep
@IgnoreExtraProperties
data class Contact(
    val uid: String = "",
    val displayName: String = "",
    val addedAt: Timestamp? = null
)

@Keep
@IgnoreExtraProperties
data class ContactRequest(
    val inviteId: String = "",
    val requesterName: String = "",
    val requestedAt: Timestamp? = null
)

data class InviteToken(val token: String, val expiresAtMillis: Long)

data class InviteCode(val code: String, val expiresAtMillis: Long)

data class AcceptedInvite(val inviterName: String, val autoApproved: Boolean)
