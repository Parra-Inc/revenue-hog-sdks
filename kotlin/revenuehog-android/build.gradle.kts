plugins {
    id("com.android.library")
    id("org.jetbrains.kotlin.android")
    `maven-publish`
}

group = "com.revenuehog"
version = "0.15.0"

android {
    namespace = "com.revenuehog.android"
    compileSdk = 35

    defaultConfig {
        minSdk = 24
        consumerProguardFiles("consumer-rules.pro")
        // For src/androidTest only (./gradlew connectedAndroidTest).
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
        // The single source of the SDK version the X-RevenueHog-SDK header
        // carries: the published Maven version above.
        buildConfigField("String", "SDK_VERSION", "\"${project.version}\"")
    }

    buildFeatures {
        buildConfig = true
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_11
        targetCompatibility = JavaVersion.VERSION_11
    }

    kotlinOptions {
        jvmTarget = "11"
    }

    publishing {
        singleVariant("release") {
            withSourcesJar()
        }
    }
}

// Play Integrity names an old AndroidX, which the app replaces with its own.
// Without this the SDK would have to compile against the old one too.
androidComponents.onVariants { it.compileConfiguration.disableConsistentResolution() }

dependencies {
    // The only runtime dependency. Play Integrity is how an install proves
    // itself to the server (device attestation), and Google ships that API
    // only in this library. Everything else (org.json, HttpURLConnection)
    // comes with the Android platform. A host app may exclude it: the SDK
    // checks for the classes at runtime and then runs unattested.
    implementation("com.google.android.play:integrity:1.6.0")
    // Not a dependency: NewIntents uses it in apps that bring it. The first
    // version with OnNewIntentProvider, so that nothing newer is used by mistake.
    compileOnly("androidx.core:core:1.8.0") { isTransitive = false }
    // Test deps below are JVM-only.
    testImplementation("junit:junit:4.13.2")
    // the mockable android.jar stubs org.json; unit tests need the real one
    testImplementation("org.json:json:20240303")
    // Device tests only: never part of the published library.
    androidTestImplementation("androidx.test:runner:1.6.2")
    androidTestImplementation("androidx.test.ext:junit:1.2.1")
}

publishing {
    publications {
        register<MavenPublication>("release") {
            groupId = "com.revenuehog"
            artifactId = "revenuehog-android"
            version = project.version.toString()
            afterEvaluate { from(components["release"]) }
            pom {
                name.set("RevenueHog Android SDK")
                description.set("RevenueHog SDK for Android: purchases linked to your user IDs, paywall products from the dashboard, churn surveys and funnel events.")
                url.set("https://github.com/Parra-Inc/revenue-hog-sdks")
                licenses {
                    license {
                        name.set("MIT")
                        url.set("https://opensource.org/licenses/MIT")
                    }
                }
            }
        }
    }
}
