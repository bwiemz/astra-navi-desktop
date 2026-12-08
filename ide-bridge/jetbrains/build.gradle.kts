plugins {
    id("java")
    id("org.jetbrains.kotlin.jvm") version "2.0.21"
    id("org.jetbrains.intellij.platform") version "2.2.1"
}

group = providers.gradleProperty("pluginGroup").get()
version = providers.gradleProperty("pluginVersion").get()

kotlin {
    jvmToolchain(17)
}

repositories {
    mavenCentral()
    intellijPlatform {
        defaultRepositories()
    }
}

dependencies {
    intellijPlatform {
        // Platform-only dependency: runs identically across Rider, CLion, IntelliJ IDEA,
        // PyCharm, WebStorm, GoLand, and RustRover with ZERO C# ReSharper backend DLLs.
        create(
            providers.gradleProperty("platformType").get(),
            providers.gradleProperty("platformVersion").get()
        )
        instrumentationTools()
    }
}

intellijPlatform {
    pluginConfiguration {
        id = "app.astranavi.idebridge"
        name = providers.gradleProperty("pluginName")
        version = providers.gradleProperty("pluginVersion")
        description = """
            Authenticated loopback (127.0.0.1) IDE bridge connecting JetBrains Rider, CLion,
            IntelliJ IDEA, PyCharm, WebStorm, and other IntelliJ Platform IDEs to Astra Navi Desktop.
            Streams frontend DocumentMarkupModel diagnostics (including Rider ReSharper C++/UHT/Clang
            highlights with zero C# backend DLL), active cursor/symbol context, and workspace-contained
            file navigation.
        """.trimIndent()

        ideaVersion {
            sinceBuild = providers.gradleProperty("pluginSinceBuild")
            untilBuild = provider { null }
        }

        vendor {
            name = "Astra Navi"
            url = "https://astranavi.app"
        }
    }

    buildSearchableOptions = false
}

tasks {
    withType<JavaCompile> {
        sourceCompatibility = "17"
        targetCompatibility = "17"
    }
}
