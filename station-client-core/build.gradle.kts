// Pure-Java Android library module shared by phone-app/, wear-app/, and xr-app/.
// INVARIANT: Strictly ZERO XR SDK dependencies so XR alpha churn never touches phone/wear.

plugins {
    id("com.android.library")
}

android {
    namespace = "app.astranavi.core"
    compileSdk = 35

    defaultConfig {
        minSdk = 29
        consumerProguardFiles("consumer-rules.pro")
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

dependencies {
    // Zero external or XR SDK dependencies — standard Android SDK & JDK crypto/TLS only.
}
