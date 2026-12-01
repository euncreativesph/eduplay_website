/**
 * EduPlay site configuration. Loaded by index.html before the app script.
 *
 * bootstrapAdminEmails: email addresses that become Admin the next time they sign in
 * or create an account, but only while no Admin exists in this browser's storage.
 * After the first Admin exists, assign every other role from Admin → Users & roles.
 * Leave the list empty to disable bootstrapping.
 *
 * googleClientId: the OAuth 2.0 Web client ID from Google Cloud Console that turns on
 * "Sign in with Google" (it is public, not a secret). The server can also take it from the
 * GOOGLE_CLIENT_ID environment variable. Leave it empty to hide the Google button.
 */
window.EDUPLAY_CONFIG = {
  bootstrapAdminEmails: [
    // 'admin@example.edu'
  ],
  googleClientId: '959851031762-n80j13t4s0ptvn3nbkef31ttfek65hvt.apps.googleusercontent.com'
};
