# The SDK asks Firebase Authentication by name whether an ID is the one of an
# anonymous account, so that it needs no dependency on it. In a minified app R8
# would rename what it looks for. The rules match nothing in an app without
# Firebase Authentication.
-keepnames class com.google.firebase.auth.FirebaseAuth
-keepclassmembers class com.google.firebase.auth.FirebaseAuth {
    public static com.google.firebase.auth.FirebaseAuth getInstance();
    public com.google.firebase.auth.FirebaseUser getCurrentUser();
}
-keepnames class com.google.firebase.auth.FirebaseUser
-keepclassmembers class com.google.firebase.auth.FirebaseUser {
    public java.lang.String getUid();
    public boolean isAnonymous();
}
