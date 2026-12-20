// Optional Wear OS 6 ProtoLayout Material 3 flavor specification.
// Keep default `scripts/build-wear.sh` zero-Gradle and < 80 KB.

plugins {
    id("com.android.application") version "8.8.0"
    id("org.jetbrains.kotlin.android") version "2.1.0"
}

android {
    namespace = "app.astranavi.watch"
    compileSdk = 36

    defaultConfig {
        applicationId = "app.astranavi.watch"
        minSdk = 30
        targetSdk = 36
        versionCode = 1
        versionName = "1.0.0-wear-m3"
    }

    sourceSets {
        getByName("main") {
            manifest.srcFile("../AndroidManifest.xml")
            java.srcDirs("../java", "../../station-client-core/src/main/java")
            res.srcDirs("../res")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

dependencies {
    implementation("androidx.wear.protolayout:protolayout:1.3.0")
    implementation("androidx.wear.protolayout:protolayout-expression:1.3.0")
    implementation("androidx.wear.protolayout:protolayout-material3:1.3.0")
    implementation("androidx.wear.tiles:tiles:1.5.0")
    implementation("androidx.wear.watchface:watchface-complications-data-source:1.2.1")
    implementation("androidx.wear:wear-ongoing:1.1.0")
    implementation("androidx.wear:wear:1.3.0")
    implementation("com.google.android.gms:play-services-wearable:19.0.0")
}
