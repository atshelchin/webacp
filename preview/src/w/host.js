// preview.webacp.dev/w/: a widget's page (webacp DESIGN.md §17.4). The demo frames it sandboxed, with scripts but no
// origin, then sends the widget's document, which is written over this one. Only a page of webacp.dev may send it.
(function () {
	var parents = self.WEBACP_PARENTS || [];
	addEventListener('message', function load(event) {
		var data = event.data;
		if (event.source !== parent || parents.indexOf(event.origin) < 0 || !data || data.webacp !== 'load' || typeof data.html !== 'string') return;
		removeEventListener('message', load);
		document.open();
		document.write(data.html);
		document.close();
	});
	parent.postMessage({ webacp: 'host-ready' }, '*');
})();
