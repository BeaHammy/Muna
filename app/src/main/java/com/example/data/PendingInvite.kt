package com.example.data

import androidx.compose.runtime.mutableStateOf

/**
 * Holds an invite token parsed from a deep link (muna://invite/<token>, e.g. opened
 * from the invite email) until the Contacts dialog is opened and consumes it.
 */
object PendingInvite {
    val token = mutableStateOf<String?>(null)
}
