package cn.mewbaka.narraleaf.player

import android.app.Activity
import android.app.AlertDialog
import android.os.Looper
import cn.mewbaka.narraleaf.player.core.InstallGameFacts
import cn.mewbaka.narraleaf.player.core.InstallPrompts
import cn.mewbaka.narraleaf.player.core.SignatureChange
import cn.mewbaka.narraleaf.player.core.Translator
import java.util.concurrent.CountDownLatch
import java.util.concurrent.atomic.AtomicInteger

/**
 * Native message boxes. [choose] shows one on the main thread and calls back with the button
 * index; [ask] blocks the calling background thread until the player answers, which is how the
 * library's install prompts are answered.
 *
 * Buttons are given in the desktop's order; the last one is the cancel answer, and dismissing the
 * box (Back, tapping outside, the activity going away) answers it too.
 */
class Dialogs(private val activity: Activity) {
    private val open = mutableSetOf<AlertDialog>()

    fun choose(title: String, message: String?, buttons: List<String>, onChoice: (Int) -> Unit) {
        check(Looper.myLooper() == Looper.getMainLooper())
        val cancel = buttons.lastIndex
        if (activity.isFinishing || activity.isDestroyed) {
            onChoice(cancel)
            return
        }
        var answered = false
        val answer = { index: Int ->
            if (!answered) {
                answered = true
                onChoice(index)
            }
        }
        val builder = AlertDialog.Builder(activity).setTitle(title)
        message?.let(builder::setMessage)
        require(buttons.size in 1..3) { "A message box has one to three buttons" }
        builder.setPositiveButton(buttons[0]) { _, _ -> answer(0) }
        if (buttons.size == 3) {
            // Stacked (labels too long to sit side by side) the bar reads positive, negative, neutral;
            // side by side the neutral button sits apart on the left. Either way cancel ends up last
            // or alone, never between the two actions.
            builder.setNegativeButton(buttons[1]) { _, _ -> answer(1) }
            builder.setNeutralButton(buttons[2]) { _, _ -> answer(cancel) }
        } else if (buttons.size == 2) {
            builder.setNegativeButton(buttons[1]) { _, _ -> answer(cancel) }
        }
        val dialog = builder.create()
        dialog.setOnDismissListener {
            open -= dialog
            answer(cancel)
        }
        open += dialog
        dialog.show()
    }

    fun ask(title: String, message: String?, buttons: List<String>): Int {
        check(Looper.myLooper() != Looper.getMainLooper()) { "ask() blocks; call it from a background thread" }
        val latch = CountDownLatch(1)
        val result = AtomicInteger(buttons.lastIndex)
        activity.runOnUiThread {
            choose(title, message, buttons) { index ->
                result.set(index)
                latch.countDown()
            }
        }
        latch.await()
        return result.get()
    }

    /** Dismiss whatever is open, answering cancel; called when the activity goes away. */
    fun dismissAll() {
        open.toList().forEach { it.dismiss() }
    }
}

/** The desktop's `confirmReplace` and `confirmPublisher`, as native dialogs. */
class InstallDialogs(private val dialogs: Dialogs, private val t: Translator) : InstallPrompts {
    override fun confirmReplace(existing: InstallGameFacts, incoming: InstallGameFacts, conflict: Boolean, signature: SignatureChange): Boolean {
        val (title, detail) = when {
            signature == SignatureChange.CHANGED -> t.t("launcher.dialog.keyChanged.title") to t.t(
                "launcher.dialog.keyChanged.detail",
                mapOf("title" to existing.title, "known" to existing.fingerprint.orEmpty(), "incoming" to incoming.fingerprint.orEmpty()),
            )
            signature == SignatureChange.REMOVED -> t.t("launcher.dialog.signatureRemoved.title") to t.t(
                "launcher.dialog.signatureRemoved.detail",
                mapOf("title" to existing.title, "known" to existing.fingerprint.orEmpty()),
            )
            conflict -> t.t("launcher.dialog.conflict.title") to t.t(
                "launcher.dialog.conflict.detail",
                mapOf("title" to existing.title, "author" to existing.author),
            )
            existing.version == incoming.version -> t.t("launcher.dialog.reinstall.title") to t.t(
                "launcher.dialog.reinstall.detail",
                mapOf("version" to existing.version),
            )
            else -> t.t("launcher.dialog.update.title") to t.t(
                "launcher.dialog.update.detail",
                mapOf("version" to existing.version, "incoming" to incoming.version),
            )
        }
        return dialogs.ask(title, detail, listOf(t.t("launcher.dialog.replace"), t.t("common.cancel"))) == 0
    }

    override fun confirmPublisher(incoming: InstallGameFacts, publisher: String, knownTitle: String, knownFingerprint: String): Boolean {
        val values = mapOf(
            "knownTitle" to knownTitle,
            "publisher" to publisher,
            "known" to knownFingerprint,
            "title" to incoming.title,
            "incoming" to incoming.fingerprint.orEmpty(),
        )
        val detail = if (incoming.fingerprint != null) {
            t.t("launcher.dialog.publisherKey.signed", values)
        } else {
            t.t("launcher.dialog.publisherKey.unsigned", values)
        }
        return dialogs.ask(
            t.t("launcher.dialog.publisherKey.title"),
            detail,
            listOf(t.t("launcher.dialog.installAnyway"), t.t("common.cancel")),
        ) == 0
    }
}
