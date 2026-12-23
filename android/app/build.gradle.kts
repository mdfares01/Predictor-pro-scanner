plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("org.jetbrains.kotlin.plugin.compose")
    id("org.jetbrains.kotlin.plugin.serialization")
}

fun rawConfig(name: String): String =
    ((System.getenv(name) ?: (project.findProperty(name) as String?) ?: "")).trim()

// Optional build-time config (env var or -P gradle property). Both can be left empty:
// the backend URL can still be entered inside the app under Settings.
fun buildConfigString(name: String): String {
    val raw = System.getenv(name) ?: (project.findProperty(name) as String?) ?: ""
    return "\"" + raw.trim().replace("\\", "\\\\").replace("\"", "\\\"") + "\""
}

android {
    namespace = "com.proscanner.app"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.proscanner.app"
        minSdk = 26
        targetSdk = 35
        versionCode = 1
        versionName = "1.0.0"

        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
        vectorDrawables {
            useSupportLibrary = true
        }

        buildConfigField("String", "DEFAULT_BACKEND_URL", buildConfigString("BACKEND_URL"))
        buildConfigField("String", "APP_TOKEN", buildConfigString("APP_TOKEN"))

        // Sentry crash/error reporting. An empty DSN simply disables the SDK.
        manifestPlaceholders["sentryDsn"] = rawConfig("SENTRY_DSN")
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro"
            )
        }
        debug {
            applicationIdSuffix = ".debug"
            isDebuggable = true
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }

    buildFeatures {
        compose = true
        buildConfig = true
    }

    packaging {
        resources {
            excludes += "/META-INF/{AL2.0,LGPL2.1}"
        }
    }
}

dependencies {
    // AndroidX Core & Lifecycle
    implementation("androidx.core:core-ktx:1.15.0")
    implementation("androidx.lifecycle:lifecycle-runtime-ktx:2.8.7")
    implementation("androidx.lifecycle:lifecycle-viewmodel-compose:2.8.7")
    implementation("androidx.activity:activity-compose:1.10.0")

    // Jetpack Compose BOM & UI
    val composeBom = platform("androidx.compose:compose-bom:2024.12.01")
    implementation(composeBom)
    androidTestImplementation(composeBom)
    implementation("androidx.compose.ui:ui")
    implementation("androidx.compose.ui:ui-graphics")
    implementation("androidx.compose.ui:ui-tooling-preview")
    implementation("androidx.compose.material3:material3")
    implementation("androidx.compose.material:material-icons-extended")
    debugImplementation("androidx.compose.ui:ui-tooling")
    debugImplementation("androidx.compose.ui:ui-test-manifest")

    // Navigation Compose
    implementation("androidx.navigation:navigation-compose:2.8.5")

    // Coroutines
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.9.0")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-play-services:1.9.0")

    // Serialization & Networking for Backend Gemini Proxy
    implementation("org.jetbrains.kotlinx:kotlinx-serialization-json:1.7.3")
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    implementation("com.squareup.okhttp3:logging-interceptor:4.12.0")

    // Accompanist for Permissions
    implementation("com.google.accompanist:accompanist-permissions:0.36.0")

    // Sentry crash and error reporting (free Developer plan); auto-initialised from manifest meta-data
    implementation("io.sentry:sentry-android:7.20.1")

    // Datastore for local preferences (Language, permissions, history)
    implementation("androidx.datastore:datastore-preferences:1.1.1")
}
