// The dashboard picker shown at the top of every dashboard page.
//
// To add a dashboard, add one line to DS_DASHBOARDS. Nothing else changes.
// This file is the same in the Sales and RevOps repositories; change both.
//
// Use on a page:  <span data-ds-dashboards="revops"></span>
//                 <script src="/dashboards.js"></script>
// The attribute names the dashboard the page belongs to.
(function () {
  var DS_DASHBOARDS = [
    { id: 'sales',  label: 'Sales',  url: 'https://sales-rep-dashboard-psi.vercel.app/sales.html' },
    { id: 'revops', label: 'RevOps', url: 'https://degree-sight-rev-ops-dashboard-v2.vercel.app/' }
  ];
  window.DS_DASHBOARDS = DS_DASHBOARDS;

  function mount(el) {
    var current = el.getAttribute('data-ds-dashboards');
    var label = document.createElement('label');
    label.style.cssText = 'display:inline-flex;align-items:center;gap:6px;font-size:12px;font-weight:500;white-space:nowrap';
    label.appendChild(document.createTextNode('Dashboard'));
    var sel = document.createElement('select');
    sel.setAttribute('aria-label', 'Choose a dashboard');
    sel.style.cssText = 'font:inherit;font-size:13px;font-weight:600;padding:5px 8px;border-radius:8px;border:1px solid rgba(0,0,0,0.18);background:#fff;color:#0B1D3A;cursor:pointer';
    DS_DASHBOARDS.forEach(function (d) {
      var o = document.createElement('option');
      o.value = d.id; o.textContent = d.label; o.selected = d.id === current;
      sel.appendChild(o);
    });
    sel.addEventListener('change', function () {
      var d = DS_DASHBOARDS.filter(function (x) { return x.id === sel.value; })[0];
      if (d && d.id !== current) location.href = d.url;
    });
    label.appendChild(sel);
    el.appendChild(label);
  }
  var nodes = document.querySelectorAll('[data-ds-dashboards]');
  for (var i = 0; i < nodes.length; i++) mount(nodes[i]);
})();
