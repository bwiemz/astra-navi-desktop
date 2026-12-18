// Thin 2D Android XR Glimmer & Projected Companion HUD (Samsung Galaxy XR + XREAL Aura).
// Zero 3D engine — alpha Glimmer/Projected APIs are strictly isolated inside xr-app/.

plugins {
    id("com.android.application") version "8.8.0"
    id("org.jetbrains.kotlin.android") version "2.1.0"
    id("org.jetbrains.kotlin.plugin.compose") version "2.1.0"
}

android {
    namespace = "app.astranavi.xr"
    compileSdk = 35

    defaultConfig {
        applicationId = "app.astranavi.xr"
        minSdk = 30
        targetSdk = 35
        versionCode = 1
        versionName = "1.0.0-xr-glimmer"
    }

    buildFeatures {
        compose = true
    }

    sourceSets {
        getByName("main") {
            manifest.srcFile("AndroidManifest.xml")
            java.srcDirs("src/main/java", "src/main/kotlin")
            res.srcDirs("src/main/res")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }
}

dependencies {
    // Shared zero-XR security & wire module (PinnedTls, TokenVault, PrivateMeshValidator, StationWireHelper)
    implementation(project(":station-client-core"))

    // Verified Dec 17, 2026 Google Maven (dl.google.com) Android XR coordinates:
    implementation("androidx.xr.runtime:runtime:1.0.0")
    implementation("androidx.xr.scenecore:scenecore:1.0.1")
    implementation("androidx.xr.arcore:arcore:1.0.0")
    implementation("androidx.xr.compose:compose:1.0.0-rc02")
    implementation("androidx.xr.projected:projected:1.0.0-alpha16")
    implementation("androidx.xr.glimmer:glimmer:1.0.0-alpha24")

    // Standard Jetpack Compose 2D foundation (zero 3D engine)
    implementation("androidx.activity:activity-compose:1.10.1")
    implementation("androidx.compose.ui:ui:1.7.8")
    implementation("androidx.compose.foundation:foundation:1.7.8")
    implementation("androidx.compose.material3:material3:1.3.1")
}
