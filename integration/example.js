// Example edition wiring. In a real edition, mintLink() asks the edition backend (Rivet Core)
// for a fresh rivetconsole:// link: single use, valid 60 seconds. The code below is a placeholder.
function mintLink() {
  return 'rivetconsole://connect?v=1&origin=https%3A%2F%2Frivet.example.com&code=' + 'A'.repeat(43);
}
var status = document.getElementById('status');
document.getElementById('connect').addEventListener('click', function () {
  // Mint BEFORE the click if you can (prefetch). If you must call the server first, the
  // navigation would happen after an await, outside the click: use a synchronous onRetry or nextLink
  // (prefetched) so Try again navigates inside the gesture. An async onRetry shows an Open button instead.
  RivetConsole.launch(mintLink(), {
    downloadUrl: 'https://github.com/TheTractorHacker/rivet-mesh/releases/latest/download/Rivet-Console-Setup.exe',
    fallbackUrl: '/devices/front-desk/web-session',
    onRetry: mintLink,
    onOpened: function () { status.textContent = 'Opening Rivet Console...'; },
    onNotInstalled: function (i) { status.textContent = i.reason === 'unsupported-platform' ? 'Windows is required.' : 'Rivet Console was not detected.'; },
    onError: function (e) { status.textContent = 'Could not start: ' + e.code; }
  });
});
