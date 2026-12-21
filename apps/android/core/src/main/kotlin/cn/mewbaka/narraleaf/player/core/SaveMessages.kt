package cn.mewbaka.narraleaf.player.core

/** Prefer shared launcher translations when available. Include private recovery locations. */
fun saveMessages(messages: CatalogTranslator) = Translator { key, params ->
    val shared = messages.t(key, params)
    if (shared != key) shared else {
        fun local(en: String, zh: String, ja: String) = when (messages.locale) {
            "zh" -> zh
            "ja" -> ja
            else -> en
        }
        val path = params["path"]?.toString().orEmpty()
        val time = params["time"]
        val available = params["available"]
        val needed = params["needed"]
        when (key) {
            "errors.saveSnapshot" -> local(
                "Exporting the save from $time.", "正在导出 $time 的存档快照。", "$time 時点のセーブをエクスポートしています。",
            )
            "errors.saveSpace" -> local(
                "Estimated space needed: $needed bytes. Available: $available bytes. $path",
                "预计需要 $needed 字节，可用 $available 字节。$path", "必要な容量は約 $needed バイト、空きは $available バイトです。$path",
            )
            "errors.saveEmptyJournal" -> local(
                "The save and its empty journal have been kept for review. $path",
                "存档和空回滚日志已一并保留，请检查。$path", "セーブと空のジャーナルを保管しました。確認してください。$path",
            )
            "errors.saveCompanions" -> local(
                "The save may need recovery. Its companion files have been kept. $path",
                "存档可能需要恢复，已保留全部伴随文件。$path", "復元が必要な可能性があります。関連ファイルを保管しました。$path",
            )
            "errors.saveJournal" -> local(
                "Save history could not be verified. Files have been kept for review.",
                "存档操作记录无法核实，已保留文件待检查。", "保存履歴を確認できません。ファイルを保管しました。",
            )
            "errors.saveUnknown" -> local(
                "The file may have been saved. Check before retrying. $path",
                "文件可能已保存，请先检查。$path", "保存が完了した可能性があります。再試行の前に確認してください。$path",
            )
            "errors.saveSwitched" -> local(
                "The file was published. Storage or readback verification is pending. $path",
                "文件已写入，目录同步或复读尚待核实。$path", "書き込み済みです。同期または再読み込みの確認が必要です。$path",
            )
            "errors.saveRetained" -> local(
                "An unfinished save has been kept for review. $path",
                "有未完成的存档操作，已保留文件待检查。$path", "保存が中断されました。確認のためファイルを保管しました。$path",
            )
            "errors.saveRecovered" -> local(
                "The previous file has been verified. Review it before starting a new operation. $path",
                "上次保存已核实，请检查后再发起新操作。$path", "前回の保存を確認しました。内容を確認してから新しい操作を開始してください。$path",
            )
            "errors.saveUnsupported" -> local(
                "This device cannot publish the save safely. The working file was kept. $path",
                "设备无法安全提交存档，已保留临时文件。$path", "この端末では安全に保存を完了できません。作業ファイルを保管しました。$path",
            )
            "errors.saveBackupChanged" -> local(
                "The current save or its backup changed. Import paused.",
                "当前进度或备份已变化，导入已暂停。", "現在のセーブまたはバックアップが変更され、インポートを中断しました。",
            )
            "errors.saveChanged" -> local(
                "The save or its location changed. Check the files before continuing. $path",
                "存档或所在位置已变化，请核实文件后再操作。$path", "セーブまたは保存先が変わりました。ファイルを確認してください。$path",
            )
            else -> shared
        }
    }
}
