const { withAppBuildGradle } = require('@expo/config-plugins');

const RELEASE_SIGNING_BLOCK = `        release {
            def keystorePath = System.getenv("HAPPY_ANDROID_KEYSTORE_FILE")
            def storePass = System.getenv("HAPPY_ANDROID_STORE_PASSWORD")
            def keyAliasValue = System.getenv("HAPPY_ANDROID_KEY_ALIAS")
            def keyPass = System.getenv("HAPPY_ANDROID_KEY_PASSWORD")
            if (!keystorePath || !storePass || !keyAliasValue || !keyPass) {
                throw new GradleException("Missing HAPPY_ANDROID_* signing environment variables for release build")
            }
            storeFile file(keystorePath)
            storePassword storePass
            keyAlias keyAliasValue
            keyPassword keyPass
        }`;

/**
 * Injects an environment-driven Android release signingConfig into android/app/build.gradle
 * so local Release APKs are always signed with the formal persistent keystore and never
 * silently fall back to debug.keystore. No secrets are written into repository or Gradle files.
 */
const withAndroidReleaseSigning = (config) => {
  return withAppBuildGradle(config, (gradleConfig) => {
    if (gradleConfig.modResults.language !== 'groovy') {
      throw new Error('withAndroidReleaseSigning only supports Groovy build.gradle');
    }

    let contents = gradleConfig.modResults.contents;

    if (!contents.includes('HAPPY_ANDROID_KEYSTORE_FILE')) {
      const signingAnchor = `        debug {\n            storeFile file('debug.keystore')\n            storePassword 'android'\n            keyAlias 'androiddebugkey'\n            keyPassword 'android'\n        }`;
      if (!contents.includes(signingAnchor)) {
        throw new Error('Could not locate debug signingConfig block in android/app/build.gradle');
      }
      contents = contents.replace(
        signingAnchor,
        `${signingAnchor}\n${RELEASE_SIGNING_BLOCK}`
      );
    }

    const releaseBuildTypeRegex = /(buildTypes\s*\{[\s\S]*?release\s*\{[\s\S]*?)signingConfig\s+signingConfigs\.debug/;
    if (!releaseBuildTypeRegex.test(contents)) {
      throw new Error('Could not locate release signingConfig assignment in android/app/build.gradle');
    }
    contents = contents.replace(releaseBuildTypeRegex, '$1signingConfig signingConfigs.release');

    gradleConfig.modResults.contents = contents;
    return gradleConfig;
  });
};

module.exports = withAndroidReleaseSigning;
