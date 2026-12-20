package com.example.data

import android.content.Context
import android.util.Log
import com.example.R
import com.google.firebase.Firebase
import com.google.firebase.auth.auth
import com.google.firebase.firestore.FirebaseFirestore
import com.google.firebase.firestore.snapshots
import com.google.firebase.functions.FirebaseFunctions
import com.google.firebase.functions.FirebaseFunctionsException
import com.google.firebase.functions.functions
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.emitAll
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.tasks.await

class GroupRepository(
    private val db: FirebaseFirestore,
    private val functions: FirebaseFunctions
) {

    constructor(context: Context) : this(
        FirebaseFirestore.getInstance(
            context.applicationContext.getString(R.string.firestore_database_id)
        ),
        Firebase.functions(FUNCTIONS_REGION)
    )

    private val auth = Firebase.auth

    suspend fun createInvite(): Result<InviteToken> = call("createInvite") { data ->
        InviteToken(
            token = data["token"] as String,
            expiresAtMillis = (data["expiresAtMillis"] as Number).toLong()
        )
    }

    suspend fun createEmailInvite(email: String): Result<Unit> =
        call("createEmailInvite", mapOf("email" to email.trim())) { }

    suspend fun createSmsCode(): Result<InviteCode> = call("createSmsCode") { data ->
        InviteCode(
            code = data["code"] as String,
            expiresAtMillis = (data["expiresAtMillis"] as Number).toLong()
        )
    }

    suspend fun acceptInvite(token: String): Result<AcceptedInvite> =
        call("acceptInvite", mapOf("token" to token.trim())) { data ->
            AcceptedInvite(
                inviterName = data["inviterName"] as? String ?: "",
                autoApproved = data["autoApproved"] as? Boolean ?: false
            )
        }

    suspend fun respondToRequest(inviteId: String, approve: Boolean): Result<Unit> =
        call("respondToRequest", mapOf("inviteId" to inviteId, "approve" to approve)) { }

    suspend fun removeContact(contactUid: String): Result<Unit> =
        call("removeContact", mapOf("contactUid" to contactUid)) { }

    fun observeContacts(): Flow<List<Contact>> = flow {
        val uid = auth.currentUser?.uid
        if (uid.isNullOrBlank()) {
            emit(emptyList())
            return@flow
        }
        emitAll(
            db.collection("groups").document(uid).collection("members")
                .snapshots()
                .map { snapshot ->
                    snapshot.documents.map { doc ->
                        Contact(
                            uid = doc.id,
                            displayName = doc.getString("displayName").orEmpty(),
                            addedAt = doc.getTimestamp("addedAt")
                        )
                    }.sortedBy { it.displayName.lowercase() }
                }
        )
    }

    fun observePendingRequests(): Flow<List<ContactRequest>> = flow {
        val uid = auth.currentUser?.uid
        if (uid.isNullOrBlank()) {
            emit(emptyList())
            return@flow
        }
        emitAll(
            db.collection("invites")
                .whereEqualTo("createdBy", uid)
                .whereEqualTo("status", "awaiting_approval")
                .snapshots()
                .map { snapshot ->
                    snapshot.documents.map { doc ->
                        ContactRequest(
                            inviteId = doc.id,
                            requesterName = doc.getString("requesterName").orEmpty(),
                            requestedAt = doc.getTimestamp("requestedAt")
                        )
                    }.sortedBy { it.requestedAt }
                }
        )
    }

    private suspend fun <T> call(
        name: String,
        payload: Map<String, Any> = emptyMap(),
        parse: (Map<*, *>) -> T
    ): Result<T> {
        return try {
            val result = functions.getHttpsCallable(name).call(payload).await()
            Result.success(parse(result.getData() as? Map<*, *> ?: emptyMap<Any, Any>()))
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            Log.e("GroupRepo", "Callable $name failed", e)
            val message = (e as? FirebaseFunctionsException)
                ?.takeIf { it.code != FirebaseFunctionsException.Code.INTERNAL }
                ?.message
            Result.failure(Exception(message ?: "Operacja nie powiodła się. Spróbuj ponownie."))
        }
    }

    private companion object {
        const val FUNCTIONS_REGION = "europe-west1"
    }
}
