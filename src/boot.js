// Tells the visitor when the app is not going to start by itself.
//
// Runs separately from src/main.js on purpose: if a module in that graph stalls or
// fails to download, nothing inside it can execute, and the page used to sit there
// looking ready with every button dead. main.js sets data-qs-ready on <body> once
// the field is live, and clears this notice if a slow load finishes after all.
const SLOW_LOAD_MS = 12000;

function showBootNotice(text) {
    const banner = document.getElementById('fatal-banner');
    if (document.body.dataset.qsReady || banner.classList.contains('visible')) return;
    banner.textContent = text;
    banner.dataset.notice = 'boot';
    banner.classList.add('visible');
    // Nothing is going to open, so stop holding the panels back for it.
    document.body.dataset.stage = 'live';
}

setTimeout(() => showBootNotice('Still loading. If the field does not appear soon, check your connection and reload the page.'), SLOW_LOAD_MS);
document.getElementById('app-module').addEventListener('error', () => {
    showBootNotice('The app could not be downloaded. Check your connection and reload the page.');
});
