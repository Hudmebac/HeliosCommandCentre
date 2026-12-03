'use strict';
/** Markdown discovery report. Pure function so it is usable from a CLI. */
function renderDiscoveryReport(report) {
  const lines = [
    '# Helios discovery report',
    '',
    `- Generated: ${new Date(report.finishedAt || Date.now()).toISOString()}`,
    `- Subnet: ${report.subnet}`,
    `- Scan mode: ${report.targeted ? 'targeted (fixed host list)' : report.deep ? 'deep (full sweep)' : 'quick (evidence-seeded hosts)'}`,
    `- Candidates probed: ${report.summary.candidates}`,
    `- Responsive hosts: ${report.summary.responsive}`,
    `- SSDP responses: ${report.summary.ssdpDevices}`,
    `- mDNS records: ${report.summary.mdnsRecords}`,
    `- ARP entries: ${report.summary.arpEntries}`,
    '',
    `> ${report.disclaimer}`,
    '',
    '## Hosts',
    '',
  ];
  for (const host of report.hosts) {
    lines.push(`### ${host.ip}${host.hostname ? ` — ${host.hostname}` : ''}`);
    lines.push('');
    lines.push(`- Suggested type: **${host.suggestion.type}** via plugin \`${host.suggestion.plugin}\` (confidence ${host.suggestion.confidence})`);
    lines.push(`- Evidence: ${host.suggestion.evidence.join('; ') || 'none'}`);
    if (host.mac) lines.push(`- MAC: ${host.mac}${host.vendor ? ` (${host.vendor})` : ''}`);
    if (host.openPorts.length) lines.push(`- Open ports: ${host.openPorts.join(', ')}`);
    if (host.upnp) {
      const identity = [host.upnp.friendlyName, host.upnp.manufacturer, host.upnp.modelName, host.upnp.modelNumber]
        .filter(Boolean)
        .join(' · ');
      if (identity) lines.push(`- UPnP identity: ${identity}`);
    }
    if (host.http && host.http.ok) {
      lines.push(`- HTTP: ${host.http.status}${host.http.title ? ` — ${host.http.title}` : ''}${host.http.server ? ` (server: ${host.http.server})` : ''}`);
    }
    if (host.suggestion.alternatives.length) {
      lines.push(`- Alternatives: ${host.suggestion.alternatives.map((alt) => `${alt.type} (${alt.confidence})`).join(', ')}`);
    }
    lines.push('- Verified: no — classification is inferred, not authenticated');
    lines.push('');
  }
  if (report.warnings.length) {
    lines.push('## Warnings', '');
    for (const warning of report.warnings) lines.push(`- ${warning}`);
  }
  return lines.join('\n');
}

module.exports = { renderDiscoveryReport };
