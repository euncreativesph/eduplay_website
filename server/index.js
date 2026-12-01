/* Runs EduPlay locally: `npm start` (data in data/eduplay.db unless TURSO_DATABASE_URL is set). */
import {app, dbConfig, ready} from './app.js';

const PORT = Number(process.env.PORT || 8000);

if (!dbConfig) {
  console.error('No database configured. Set TURSO_DATABASE_URL, or unset VERCEL to use a local file.');
  process.exit(1);
}
try {
  await ready;
} catch (error) {
  console.error(`Could not open the database (${dbConfig.label}):`, error.message);
  process.exit(1);
}

const server = app.listen(PORT, () => console.log(`EduPlay is running at http://localhost:${PORT}  (data: ${dbConfig.label})`));
const shutdown = () => {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
