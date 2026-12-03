/**
 * English source catalog.
 *
 * Every key lives here first. `zh` and `ja` may omit a key (it falls back to English at runtime),
 * but `parity.test.ts` requires them to translate all of them, and the build rejects a key this
 * file does not define.
 *
 * Copy rules follow Studio's help system: labels are noun phrases with no ending punctuation,
 * expectations are one short sentence, no em dash, and no text explains how the product works
 * internally.
 */
export const en = {
    common: {
        appName: "NarraLeaf Player",
        close: "Close",
        cancel: "Cancel",
        delete: "Delete",
        refresh: "Refresh",
        import: "Import",
        export: "Export",
        open: "Open",
        copy: "Copy",
        copied: "Copied",
        copyFailed: "Copy failed.",
        retry: "Try again",
        loading: "Loading…",
        done: "Done",
        confirm: "Confirm",
        never: "Not played",
        justNow: "Just now",
        minutesAgo: "{count} min ago",
        hoursAgo: "{count} hr ago",
        daysAgo: "{count} days ago",
    },

    launcher: {
        subtitle: {
            empty: "No games",
            games: {
                one: "{count} game",
                other: "{count} games",
            },
            running: {
                one: "{count} running",
                other: "{count} running",
            },
        },
        importGame: "Import game",
        importing: "Importing…",
        empty: {
            title: "No games",
            description: "Imported .nlgame packages appear here.",
            action: "Import game package",
        },
        tile: {
            running: "Running",
            saveCount: {
                one: "{count} save",
                other: "{count} saves",
            },
        },
        menu: {
            start: "Start",
            quickStart: "Quick start",
            continue: "Continue",
            defaultHint: "Default",
            defaultLaunchMode: "Default launch mode",
            followGlobal: "Global default ({mode})",
            startMode: "Start",
            quickStartMode: "Quick start",
            saves: "Save data",
            info: "Game info",
            remove: "Remove game",
        },
        drag: {
            overlay: "Drop to import game packages",
            onlyPackages: "Only .nlgame game packages can be imported.",
        },
        install: {
            imported: "Imported {title}",
            updated: "Updated {title}",
            reinstalled: "Reinstalled {title}",
            importedMany: {
                one: "Imported {count} game",
                other: "Imported {count} games",
            },
        },
        remove: {
            removed: "Removed {title}",
        },
        errors: {
            startupTitle: "NarraLeaf Player could not start",
            launchFailed: "The game could not be started.",
            installFailed: "The game package could not be imported.",
            loadLibrary: "The game library could not be read.",
            unavailable: "The launcher is not available. Open this page from NarraLeaf Player.",
        },
        dialog: {
            importTitle: "Import game package",
            importFilter: "NarraLeaf game package",
            remove: {
                title: "Remove game",
                message: "Remove {title}?",
                detail: "The game files will be deleted. Saves can be kept or deleted.",
                keepSaves: "Remove and keep saves",
                deleteSaves: "Remove and delete saves",
            },
            conflict: {
                title: "Game identifier conflict",
                detail: "{title} ({author}) is installed with the same game identifier. Replacing it makes both packages share one save file.",
            },
            update: {
                title: "Update game",
                detail: "{version} is installed. Replace it with {incoming}? Saves are kept.",
            },
            reinstall: {
                title: "Reinstall game",
                detail: "{version} is installed. Reinstalling replaces the game files. Saves are kept.",
            },
            replace: "Replace",
        },
    },

    saves: {
        title: "Save data",
        count: {
            one: "{count} save",
            other: "{count} saves",
        },
        loading: "Loading saves…",
        importSaves: "Import saves",
        exportSaves: "Export saves",
        reveal: "Show save file",
        runningNotice: "The game is running. Importing and deleting saves are unavailable.",
        empty: {
            title: "No saves",
            description: "Save slots appear here after the game writes one.",
        },
        slot: {
            autoSave: "Autosave {index}",
            localeRestart: "Language restart slot",
            reserved: "Reserved slot {id}",
            player: "Save {id}",
        },
        exported: "Save file exported.",
        imported: {
            one: "Imported {count} save",
            other: "Imported {count} saves",
        },
        deleted: "Save deleted.",
        playtime: {
            hours: "{hours} hr {minutes} min",
            minutes: "{minutes} min",
            lessThanMinute: "Less than a minute",
        },
        dialog: {
            exportTitle: "Export saves",
            exportFilter: "NarraLeaf save file",
            importTitle: "Import saves",
        },
    },

    info: {
        title: "Game info",
        fields: {
            title: "Title",
            author: "Author",
            version: "Version",
            status: "Status",
            gameId: "Game identifier",
            installedAt: "Installed",
            lastPlayed: "Last played",
            launchCount: "Launches",
            installDir: "Install location",
            saveFile: "Save file",
        },
        running: "Running",
        notRunning: "Not running",
        launches: {
            one: "{count} time",
            other: "{count} times",
        },
        openFolder: "Open game folder",
        reveal: "Show",
    },

    settings: {
        title: "Settings",
        subtitle: "Launcher behavior and data location",
        defaultLaunchMode: "Default launch",
        defaultLaunchModeHelp: "Used when a game tile is clicked. Quick start skips the title screen.",
        appearance: "Appearance",
        theme: {
            system: "Use system setting",
            light: "Light",
            dark: "Dark",
        },
        dataLocation: "Data location",
        dataLocationHelp: "Games, saves and settings are stored here.",
        portableNote: "Portable mode keeps data beside the application.",
        open: "Open",
    },

    errors: {
        choosePackage: "Choose a .nlgame game package.",
        readPackage: "The game package could not be read.",
        notPackage: "That file is not a NarraLeaf game package.",
        missingRuntime: "The game package is missing required files: {files}.",
        installFailed: "The game package could not be installed.",
        recordFailed: "The installation could not be recorded.",
        removeFailed: "The game files could not be deleted.",
        fileNotFound: "File not found.",
        noPermission: "No permission to write.",
        notInstalled: "That game is not installed.",
        newerPlayer: "This game needs a newer NarraLeaf Player.",
        noSaves: "This game has no save to continue from.",
        gameRunningDelete: "The game is running. Saves cannot be deleted.",
        gameRunningImport: "The game is running. Saves cannot be imported.",
        saveReadFailed: "The save file could not be read.",
        saveWriteFailed: "The save file could not be written.",
        exportFailed: "The save file could not be exported.",
        importFailed: "The save file could not be imported.",
        cancelled: "Installation cancelled.",
        invalidSettings: "That setting is not valid.",
        invalidLaunchMode: "That launch mode is not valid.",
        invalidTheme: "That theme is not valid.",
        requestFailed: "The operation failed.",
        onlyLauncher: "This can only be called from the launcher window.",
        externalUrl: "Only http, https and mailto links can be opened.",
        savePathSelf: "The save file cannot be exported over itself.",
        saveWrongGame: "That save belongs to another game.",
        saveNewer: "That save was written by a newer Player version.",
        saveNotSave: "That file is not a NarraLeaf save file.",
        saveCorrupt: "The save file is damaged.",
        saveImportConflict: "Saves cannot be imported while the game is running.",
        saveBackupFailed: "The current save file could not be backed up.",
    },
} as const;
