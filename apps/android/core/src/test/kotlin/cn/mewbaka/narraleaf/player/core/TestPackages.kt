package cn.mewbaka.narraleaf.player.core

import java.io.ByteArrayOutputStream
import java.io.File
import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject

/** Writes `.nlgame` files for tests, in the same layout as `writePlayerPackage`. */
object TestPackages {
    val RUNTIME_FILES = listOf("index.html", "pack.json", "renderer.js", "renderer.css", "player.js")

    fun manifest(
        gameId: String = "@mewbaka/game",
        title: String = "Game",
        author: String = "Mewbaka",
        version: String = "1.0.0",
        hostApi: Int = 1,
        quickStart: Boolean = true,
        icons: Map<String, String> = emptyMap(),
    ): String = Json.encodeToString(
        JsonElement.serializer(),
        buildJsonObject {
            put("schemaVersion", JsonPrimitive(1))
            put("gameId", JsonPrimitive(gameId))
            put("title", JsonPrimitive(title))
            put("author", JsonPrimitive(author))
            put("version", JsonPrimitive(version))
            put("hostApi", JsonPrimitive(hostApi))
            put("capabilities", buildJsonObject { put("quickStart", JsonPrimitive(quickStart)) })
            put("entry", JsonPrimitive("index.html"))
            if (icons.isNotEmpty()) {
                put("icons", buildJsonObject { icons.forEach { (key, path) -> put(key, JsonPrimitive(path)) } })
            }
        },
    )

    /** A runnable package: the manifest plus every runtime file and [extra] files. */
    fun write(
        target: File,
        manifestJson: String = manifest(),
        extra: Map<String, ByteArray> = emptyMap(),
        signWith: TestKey? = null,
        omit: Set<String> = emptySet(),
        /** Overrides the game the index names, leaving the manifest alone; for inconsistency tests. */
        indexGameId: String? = null,
    ): File {
        val gameId = GameManifests.parse(Json.parseToJsonElement(manifestJson)).gameId
        val files = linkedMapOf("manifest.json" to manifestJson.toByteArray())
        for (path in RUNTIME_FILES.filter { it !in omit }) {
            files[path] = "/* $path */".toByteArray()
        }
        files.putAll(extra)
        val directories = files.keys.flatMap { path ->
            path.split('/').dropLast(1).runningReduce { acc, segment -> "$acc/$segment" }
        }.distinct().sorted()
        val body = ByteArrayOutputStream()
        val entries = files.map { (path, bytes) ->
            body.write(bytes)
            PackageFileEntry(path, bytes.size.toLong(), sha256Hex(bytes))
        }
        var index = PackageIndex(indexGameId ?: gameId, "2026-12-02T00:00:00.000Z", directories, entries, null)
        if (signWith != null) {
            index = signWith.sign(index)
        }
        val indexJson = Json.encodeToString(
            JsonElement.serializer(),
            buildJsonObject {
                put("format", JsonPrimitive(PackageFormat.FORMAT))
                put("version", JsonPrimitive(1))
                put("gameId", JsonPrimitive(index.gameId))
                put("createdAt", JsonPrimitive(index.createdAt))
                put("directories", JsonArray(index.directories.map(::JsonPrimitive)))
                put(
                    "files",
                    JsonArray(
                        index.files.map {
                            buildJsonObject {
                                put("path", JsonPrimitive(it.path))
                                put("size", JsonPrimitive(it.size))
                                put("sha256", JsonPrimitive(it.sha256))
                            }
                        },
                    ),
                )
                index.signature?.let {
                    put(
                        "signature",
                        buildJsonObject {
                            put("algorithm", JsonPrimitive(it.algorithm))
                            put("publicKey", JsonPrimitive(it.publicKey))
                            put("value", JsonPrimitive(it.value))
                        },
                    )
                }
            },
        ).toByteArray()
        val out = ByteArrayOutputStream()
        out.write(byteArrayOf(0x4e, 0x4c, 0x47, 0x41, 0x4d, 0x45, 0x00, 0x01))
        out.write(body.toByteArray())
        out.write(indexJson)
        out.write(ByteBuffer.allocate(4).order(ByteOrder.LITTLE_ENDIAN).putInt(indexJson.size).array())
        target.parentFile?.mkdirs()
        target.writeBytes(out.toByteArray())
        return target
    }
}
