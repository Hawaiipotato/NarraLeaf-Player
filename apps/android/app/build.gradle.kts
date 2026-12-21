import org.gradle.api.file.ConfigurableFileCollection
import org.gradle.api.file.DirectoryProperty
import org.gradle.api.file.FileSystemOperations
import javax.inject.Inject

plugins {
    alias(libs.plugins.android.application)
}

android {
    namespace = "cn.mewbaka.narraleaf.player"
    compileSdk = 36

    defaultConfig {
        applicationId = "cn.mewbaka.narraleaf.player"
        minSdk = 26
        targetSdk = 36
        versionCode = 1
        versionName = "0.1.0"
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
    }

    externalNativeBuild {
        ndkBuild {
            path = file("src/main/jni/Android.mk")
        }
    }

    buildFeatures {
        buildConfig = true
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    buildTypes {
        release {
            isMinifyEnabled = false
        }
    }

    lint {
        // The launcher UI is a web page; its strings live in launcher-i18n, not in res/values.
        disable += "SetJavaScriptEnabled"
        abortOnError = true
        checkDependencies = true
    }
}

kotlin {
    jvmToolchain(17)
}

dependencies {
    implementation(project(":core"))
    implementation(libs.androidx.webkit)
    implementation(libs.androidx.sqlite.bundled)
    implementation(libs.kotlinx.serialization.json)

    androidTestImplementation("androidx.test:runner:1.6.2")
    androidTestImplementation("junit:junit:4.13.2")
}

/**
 * Copies the launcher page (`packages/launcher-ui/dist`) and the message catalogs
 * (`packages/launcher-i18n/dist/catalogs.json`) into generated assets. Both are build outputs of the
 * JavaScript workspace: run `yarn build:packages && yarn workspace @narraleaf/player-launcher-ui build`
 * at the repository root first.
 */
abstract class CopyLauncherAssets : DefaultTask() {
    @get:InputFiles
    abstract val launcherDist: ConfigurableFileCollection

    @get:InputFiles
    abstract val catalogs: ConfigurableFileCollection

    @get:OutputDirectory
    abstract val outputDir: DirectoryProperty

    @get:Inject
    abstract val files: FileSystemOperations

    @TaskAction
    fun copy() {
        val dist = launcherDist.singleFile
        val catalogFile = catalogs.singleFile
        check(File(dist, "index.html").isFile) {
            "The launcher page is not built: ${dist.path} has no index.html. Run `yarn workspace @narraleaf/player-launcher-ui build` at the repository root."
        }
        check(catalogFile.isFile) {
            "The message catalogs are not built: ${catalogFile.path} is missing. Run `yarn build:packages` at the repository root."
        }
        files.sync {
            into(outputDir)
            from(dist) { into("launcher") }
            from(catalogFile) { into("i18n") }
        }
    }
}

val repositoryRoot = rootDir.resolve("../..")
val copyLauncherAssets = tasks.register<CopyLauncherAssets>("copyLauncherAssets") {
    launcherDist.from(repositoryRoot.resolve("packages/launcher-ui/dist"))
    catalogs.from(repositoryRoot.resolve("packages/launcher-i18n/dist/catalogs.json"))
    outputDir.set(layout.buildDirectory.dir("generated/launcherAssets"))
}

androidComponents {
    onVariants { variant ->
        variant.sources.assets?.addGeneratedSourceDirectory(copyLauncherAssets, CopyLauncherAssets::outputDir)
    }
}
