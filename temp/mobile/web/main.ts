// The TaskON app's engine, loaded by the dashboard page before app.js. The shims come first: src/store reads
// chrome.storage when it is loaded.
import './shims';
import './backend';
