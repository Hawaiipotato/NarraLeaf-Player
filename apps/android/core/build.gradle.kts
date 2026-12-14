plugins {
    alias(libs.plugins.kotlin.jvm)
    alias(libs.plugins.kotlin.serialization)
}

// Plain JVM on purpose: everything here runs in unit tests against the repository's shared
// fixtures, without an emulator. The Android app supplies platform pieces (the SQLite driver,
// files, the WebView) from outside.
kotlin {
    jvmToolchain(17)
}

dependencies {
    implementation(libs.kotlinx.serialization.json)
    implementation(libs.bouncycastle.prov)
    // The save reader uses explicit read-only and existing-file open flags on both platforms.
    api(libs.androidx.sqlite)
    api(libs.androidx.sqlite.bundled)

    testImplementation(libs.junit.jupiter)
    testRuntimeOnly(libs.junit.platform.launcher)
}

tasks.test {
    useJUnitPlatform()
    // The byte-level fixtures live at the repository root and are shared with the TS and Swift
    // readers; tests read them in place rather than copying.
    systemProperty("nl.fixtures", rootProject.file("../../fixtures").absolutePath)
    // Files the tests write for the desktop reader to check (see apps/desktop/scripts/save-fixture.ts).
    systemProperty("nl.crossOut", layout.buildDirectory.dir("cross").get().asFile.absolutePath)
}
