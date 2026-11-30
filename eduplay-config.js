/**
 * EduPlay site configuration. Loaded by index.html before the app script.
 *
 * bootstrapAdminEmails: email addresses that become Admin the next time they sign in
 * or create an account, but only while no Admin exists in this browser's storage.
 * After the first Admin exists, assign every other role from Admin → Users & roles.
 * Leave the list empty to disable bootstrapping.
 */
window.EDUPLAY_CONFIG = {
  bootstrapAdminEmails: [
    // 'admin@example.edu'
  ]
};
