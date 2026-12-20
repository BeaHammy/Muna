package com.example.ui

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import com.example.data.AppStrings
import com.example.data.Contact
import com.example.data.ContactRequest
import com.example.data.GroupRepository
import com.example.data.InviteCode
import com.example.data.InviteToken
import com.example.ui.theme.*
import kotlinx.coroutines.launch
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

@Composable
fun ContactsDialog(
    repository: GroupRepository,
    onDismiss: () -> Unit
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()

    val contacts by repository.observeContacts().collectAsState(initial = emptyList<Contact>())
    val requests by repository.observePendingRequests().collectAsState(initial = emptyList<ContactRequest>())

    var isBusy by remember { mutableStateOf(false) }
    var message by remember { mutableStateOf<String?>(null) }
    var isError by remember { mutableStateOf(false) }
    var invite by remember { mutableStateOf<InviteToken?>(null) }
    var smsCode by remember { mutableStateOf<InviteCode?>(null) }
    var emailAddress by remember { mutableStateOf("") }
    var tokenInput by remember { mutableStateOf("") }
    var contactToRemove by remember { mutableStateOf<Contact?>(null) }

    fun report(text: String, error: Boolean) {
        message = text
        isError = error
    }

    fun <T> run(block: suspend () -> Result<T>, onSuccess: (T) -> Unit) {
        scope.launch {
            isBusy = true
            message = null
            val result = block()
            isBusy = false
            result.onSuccess(onSuccess)
            result.onFailure { report(it.message ?: AppStrings.get(context, "contacts_error"), true) }
        }
    }

    val textFieldColors = OutlinedTextFieldDefaults.colors(
        focusedTextColor = InkPrimary,
        unfocusedTextColor = InkPrimary,
        focusedLabelColor = PrimaryBlue,
        unfocusedLabelColor = InkSecondary,
        focusedBorderColor = PrimaryBlue,
        unfocusedBorderColor = BorderNeutral,
        cursorColor = PrimaryBlue,
        focusedContainerColor = CardSurface,
        unfocusedContainerColor = CardSurface
    )

    Dialog(onDismissRequest = { if (!isBusy) onDismiss() }) {
        Card(
            modifier = Modifier.fillMaxWidth().wrapContentHeight(),
            shape = RoundedCornerShape(20.dp),
            colors = CardDefaults.cardColors(containerColor = CardSurface, contentColor = InkPrimary)
        ) {
            Column(
                modifier = Modifier.verticalScroll(rememberScrollState()).padding(22.dp),
                verticalArrangement = Arrangement.spacedBy(14.dp)
            ) {
                Text(
                    AppStrings.get(context, "contacts_title"),
                    style = MaterialTheme.typography.headlineMedium,
                    color = OnPrimaryContainer
                )

                message?.let {
                    Surface(
                        color = (if (isError) DangerRed else SuccessGreen).copy(alpha = 0.1f),
                        shape = RoundedCornerShape(10.dp),
                        modifier = Modifier.fillMaxWidth()
                    ) {
                        Text(
                            it,
                            color = if (isError) DangerRed else SuccessGreen,
                            fontSize = 15.sp,
                            fontWeight = FontWeight.Medium,
                            modifier = Modifier.padding(12.dp)
                        )
                    }
                }

                if (requests.isNotEmpty()) {
                    SectionTitle(AppStrings.get(context, "contacts_requests"))
                    requests.forEach { req ->
                        Surface(
                            border = BorderStroke(1.5.dp, PrimaryBlue),
                            shape = RoundedCornerShape(12.dp),
                            color = MineCardBg,
                            modifier = Modifier.fillMaxWidth()
                        ) {
                            Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                                Text(
                                    "${req.requesterName} ${AppStrings.get(context, "contacts_wants_to_join")}",
                                    fontSize = 17.sp,
                                    fontWeight = FontWeight.SemiBold
                                )
                                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                    Button(
                                        onClick = {
                                            run({ repository.respondToRequest(req.inviteId, true) }) {
                                                report(AppStrings.get(context, "contacts_approved"), false)
                                            }
                                        },
                                        enabled = !isBusy,
                                        colors = ButtonDefaults.buttonColors(containerColor = SuccessGreen, contentColor = OnPrimaryWhite),
                                        modifier = Modifier.weight(1f).defaultMinSize(minHeight = 48.dp)
                                    ) { Text(AppStrings.get(context, "contacts_approve"), fontWeight = FontWeight.Bold) }
                                    OutlinedButton(
                                        onClick = {
                                            run({ repository.respondToRequest(req.inviteId, false) }) {
                                                report(AppStrings.get(context, "contacts_rejected"), false)
                                            }
                                        },
                                        enabled = !isBusy,
                                        modifier = Modifier.weight(1f).defaultMinSize(minHeight = 48.dp)
                                    ) { Text(AppStrings.get(context, "contacts_reject"), color = DangerRed) }
                                }
                            }
                        }
                    }
                }

                SectionTitle(AppStrings.get(context, "contacts_mine"))
                if (contacts.isEmpty()) {
                    Text(AppStrings.get(context, "contacts_empty"), fontSize = 15.sp, color = InkSecondary)
                }
                contacts.forEach { contact ->
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween
                    ) {
                        Text(
                            contact.displayName.ifBlank { contact.uid },
                            fontSize = 18.sp,
                            fontWeight = FontWeight.SemiBold,
                            modifier = Modifier.weight(1f)
                        )
                        TextButton(onClick = { contactToRemove = contact }, enabled = !isBusy) {
                            Text(AppStrings.get(context, "contacts_remove"), color = DangerRed)
                        }
                    }
                }

                HorizontalDivider(color = BorderNeutral)

                SectionTitle(AppStrings.get(context, "contacts_invite"))
                val currentInvite = invite
                if (currentInvite == null) {
                    Text(AppStrings.get(context, "contacts_invite_desc"), fontSize = 15.sp, color = InkSecondary)
                    Button(
                        onClick = { run({ repository.createInvite() }) { invite = it } },
                        enabled = !isBusy,
                        colors = ButtonDefaults.buttonColors(containerColor = PrimaryBlue, contentColor = OnPrimaryWhite),
                        modifier = Modifier.fillMaxWidth().defaultMinSize(minHeight = 48.dp)
                    ) { Text(AppStrings.get(context, "contacts_generate"), fontWeight = FontWeight.Bold) }
                } else {
                    val until = SimpleDateFormat("HH:mm", Locale.getDefault()).format(Date(currentInvite.expiresAtMillis))
                    Text(
                        "${AppStrings.get(context, "contacts_valid_until")} $until",
                        fontSize = 15.sp,
                        color = InkSecondary
                    )
                    OutlinedTextField(
                        value = currentInvite.token,
                        onValueChange = {},
                        readOnly = true,
                        textStyle = MaterialTheme.typography.bodyMedium.copy(color = InkPrimary),
                        colors = textFieldColors,
                        modifier = Modifier.fillMaxWidth()
                    )
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        OutlinedButton(
                            onClick = {
                                copyToClipboard(context, currentInvite.token)
                                report(AppStrings.get(context, "contacts_copied"), false)
                            },
                            modifier = Modifier.weight(1f).defaultMinSize(minHeight = 48.dp)
                        ) { Text(AppStrings.get(context, "contacts_copy")) }
                        Button(
                            onClick = { shareToken(context, currentInvite.token) },
                            colors = ButtonDefaults.buttonColors(containerColor = PrimaryBlue, contentColor = OnPrimaryWhite),
                            modifier = Modifier.weight(1f).defaultMinSize(minHeight = 48.dp)
                        ) { Text(AppStrings.get(context, "contacts_share")) }
                    }
                }

                HorizontalDivider(color = BorderNeutral)

                SectionTitle(AppStrings.get(context, "contacts_email_section"))
                Text(AppStrings.get(context, "contacts_email_desc"), fontSize = 15.sp, color = InkSecondary)
                OutlinedTextField(
                    value = emailAddress,
                    onValueChange = { emailAddress = it.trim().take(254) },
                    label = { Text(AppStrings.get(context, "email_label"), fontSize = 16.sp) },
                    textStyle = MaterialTheme.typography.bodyMedium.copy(color = InkPrimary),
                    colors = textFieldColors,
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth()
                )
                Button(
                    onClick = {
                        run({ repository.createEmailInvite(emailAddress) }) {
                            emailAddress = ""
                            report(AppStrings.get(context, "contacts_email_sent"), false)
                        }
                    },
                    enabled = !isBusy && emailAddress.contains("@") && emailAddress.length > 4,
                    colors = ButtonDefaults.buttonColors(containerColor = PrimaryBlue, contentColor = OnPrimaryWhite),
                    modifier = Modifier.fillMaxWidth().defaultMinSize(minHeight = 48.dp)
                ) { Text(AppStrings.get(context, "contacts_email_send"), fontWeight = FontWeight.Bold) }

                HorizontalDivider(color = BorderNeutral)

                SectionTitle(AppStrings.get(context, "contacts_sms_section"))
                val currentSmsCode = smsCode
                if (currentSmsCode == null) {
                    Text(AppStrings.get(context, "contacts_sms_desc"), fontSize = 15.sp, color = InkSecondary)
                    Button(
                        onClick = { run({ repository.createSmsCode() }) { smsCode = it } },
                        enabled = !isBusy,
                        colors = ButtonDefaults.buttonColors(containerColor = PrimaryBlue, contentColor = OnPrimaryWhite),
                        modifier = Modifier.fillMaxWidth().defaultMinSize(minHeight = 48.dp)
                    ) { Text(AppStrings.get(context, "contacts_sms_generate"), fontWeight = FontWeight.Bold) }
                } else {
                    val until = SimpleDateFormat("HH:mm", Locale.getDefault()).format(Date(currentSmsCode.expiresAtMillis))
                    Text(
                        "${AppStrings.get(context, "contacts_valid_until")} $until",
                        fontSize = 15.sp,
                        color = InkSecondary
                    )
                    Text(
                        currentSmsCode.code,
                        style = MaterialTheme.typography.headlineMedium,
                        fontWeight = FontWeight.Bold,
                        color = InkPrimary,
                        modifier = Modifier.fillMaxWidth()
                    )
                    Button(
                        onClick = { shareSmsCode(context, currentSmsCode.code) },
                        colors = ButtonDefaults.buttonColors(containerColor = PrimaryBlue, contentColor = OnPrimaryWhite),
                        modifier = Modifier.fillMaxWidth().defaultMinSize(minHeight = 48.dp)
                    ) { Text(AppStrings.get(context, "contacts_sms_share"), fontWeight = FontWeight.Bold) }
                }

                HorizontalDivider(color = BorderNeutral)

                SectionTitle(AppStrings.get(context, "contacts_join"))
                OutlinedTextField(
                    value = tokenInput,
                    onValueChange = { tokenInput = it.trim().take(128) },
                    label = { Text(AppStrings.get(context, "contacts_token_label"), fontSize = 16.sp) },
                    textStyle = MaterialTheme.typography.bodyMedium.copy(color = InkPrimary),
                    colors = textFieldColors,
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth()
                )
                Button(
                    onClick = {
                        run({ repository.acceptInvite(tokenInput) }) { accepted ->
                            tokenInput = ""
                            val key = if (accepted.autoApproved) "contacts_joined_group" else "contacts_request_sent"
                            report("${AppStrings.get(context, key)} ${accepted.inviterName}", false)
                        }
                    },
                    enabled = !isBusy && tokenInput.length >= 6,
                    colors = ButtonDefaults.buttonColors(containerColor = SuccessGreen, contentColor = OnPrimaryWhite),
                    modifier = Modifier.fillMaxWidth().defaultMinSize(minHeight = 48.dp)
                ) { Text(AppStrings.get(context, "contacts_send_request"), fontWeight = FontWeight.Bold) }

                TextButton(
                    onClick = onDismiss,
                    enabled = !isBusy,
                    modifier = Modifier.align(Alignment.End).defaultMinSize(minHeight = 48.dp)
                ) { Text(AppStrings.get(context, "close"), fontSize = 17.sp, color = InkSecondary) }
            }
        }
    }

    contactToRemove?.let { target ->
        AlertDialog(
            onDismissRequest = { contactToRemove = null },
            title = { Text(AppStrings.get(context, "contacts_remove")) },
            text = { Text("${AppStrings.get(context, "contacts_remove_confirm")} ${target.displayName}?") },
            confirmButton = {
                TextButton(onClick = {
                    contactToRemove = null
                    run({ repository.removeContact(target.uid) }) {
                        report(AppStrings.get(context, "contacts_removed"), false)
                    }
                }) { Text(AppStrings.get(context, "contacts_remove"), color = DangerRed) }
            },
            dismissButton = {
                TextButton(onClick = { contactToRemove = null }) { Text(AppStrings.get(context, "cancel")) }
            }
        )
    }
}

@Composable
private fun SectionTitle(text: String) {
    Text(text, fontSize = 18.sp, fontWeight = FontWeight.Bold, color = OnPrimaryContainer)
}

private fun copyToClipboard(context: Context, token: String) {
    val clipboard = context.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
    clipboard.setPrimaryClip(ClipData.newPlainText("invite", token))
}

private fun shareToken(context: Context, token: String) {
    val send = Intent(Intent.ACTION_SEND).apply {
        type = "text/plain"
        putExtra(Intent.EXTRA_TEXT, token)
    }
    context.startActivity(Intent.createChooser(send, null))
}

// Opens the OS share sheet with the SMS code prefilled; the user picks their own
// messaging app and sends it manually — no SEND_SMS permission is requested.
private fun shareSmsCode(context: Context, code: String) {
    val text = "Dołącz do mnie w aplikacji Muna! Kod zaproszenia: $code"
    val send = Intent(Intent.ACTION_SEND).apply {
        type = "text/plain"
        putExtra("sms_body", text)
        putExtra(Intent.EXTRA_TEXT, text)
    }
    context.startActivity(Intent.createChooser(send, null))
}
