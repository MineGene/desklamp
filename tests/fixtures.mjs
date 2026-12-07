// Sample manuals for the tests, written as real (tiny) PDFs.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/**
 * A minimal PDF: each page is lines of Helvetica text; a line starting "# " is a large heading.
 * @param {string[][]} pages @param {string} title @returns {Buffer}
 */
export function makePdf(pages, title) {
  const esc = (/** @type {string} */ s) => s.replace(/[\\()]/g, (c) => `\\${c}`);
  const objs = ['<< /Type /Catalog /Pages 2 0 R >>', '', '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>'];
  const kids = [];
  for (const lines of pages) {
    const line = (/** @type {string} */ l) => (l.startsWith('# ') ? `/F1 20 Tf (${esc(l.slice(2))}) Tj T* /F1 11 Tf` : `(${esc(l)}) Tj T*`);
    const body = `BT /F1 11 Tf 22 TL 50 790 Td ${lines.map(line).join(' ')} ET`;
    objs.push(`<< /Length ${Buffer.byteLength(body, 'latin1')} >>\nstream\n${body}\nendstream`);
    objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R >> >> /Contents ${objs.length} 0 R >>`);
    kids.push(`${objs.length} 0 R`);
  }
  objs[1] = `<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${kids.length} >>`;
  objs.push(`<< /Title (${esc(title)}) >>`);
  let out = '%PDF-1.4\n';
  const at = objs.map((o, i) => {
    const n = Buffer.byteLength(out, 'latin1');
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
    return n;
  });
  const xref = Buffer.byteLength(out, 'latin1');
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${at.map((n) => `${String(n).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R /Info ${objs.length} 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

/** @type {Record<string, {title: string, pages: string[][]} | string>} */
export const MANUALS = {
  'Hydraulic Pump HP-200.pdf': {
    title: 'HP-200 Hydraulic Pump Overhaul',
    pages: [
      ['HP-200 Hydraulic Pump', 'Overhaul and maintenance', 'Section 1 Introduction'],
      ['Section 2 Removal', 'Disconnect the pressure line (P/N 45-1120) and drain the reservoir.', 'Torque: 25 Nm (18 lb-ft)'],
      ['Section 3 Seals', 'Replace O-ring MS28775-228 and the backup ring.', 'Lubricate with fluid MIL-PRF-5606.', 'Use a 7/8" wrench on the fitting.'],
      ['Fuel filter element replacement is covered in the engine manual.', 'Pump pressure 3000 psi @ 70 F.'],
      ['Test: run at 50% load for 10 min; check for leaks.', 'Cost estimate: $120 per kit.'],
      [],
    ],
  },
  'Engine Fuel System.pdf': {
    title: 'Engine Fuel System',
    pages: [
      ['Engine Fuel System', 'Maintenance manual'],
      ['Fuel filter element replacement', 'Remove the filter bowl and discard the old element.'],
      ['Replacement of the element requires the fuel to be drained first; see the filter notes.'],
      ['Bolt #10-32 UNF x 1/2 in, torque 35 in-lb.', 'Thread 1/4-28 UNF on the inlet.'],
      [
        'Metric bolt M8x1.25 (grade 8.8)', '[CAUTION] Do not exceed {MAX} rpm.', 'Wire pins 1-4 to <GND> | <SIG>',
        'Settings file C:\\Tools\\fuel.cfg', 'Reset with Ctrl+Alt+Del', 'Use ~5 mL; mix ratio 3:1', 'Contact tech@shop for help',
        'Set var_name = value^2', "Item `A` and 'B' and \"C\"", 'Q&A in section 4.2.1', 'Flow 2 + 2 = 4 gal/min? Yes!',
      ],
    ],
  },
  'Valve Assembly.pdf': {
    title: 'Check Valve Assembly',
    pages: [
      ['Check Valve Assembly'],
      ['Spring P/N 77-3300: inspect for wear.'],
      ['Seat lapping procedure.', 'Compact system replacement is not covered here.'],
      ['Hydraulic valve test at rated flow.'],
    ],
  },
  'Landing Gear.pdf': {
    title: 'Landing Gear',
    pages: Array.from({ length: 8 }, (_, i) => [i ? `Gear inspection step ${i}` : 'Landing Gear', 'Check the gear for wear.']),
  },
  'sub/Electrical Wiring.pdf': {
    title: 'Electrical Wiring',
    pages: [['Wire harness W-1234-A', 'Connector J12 pin 7', 'Break room café notes']],
  },
  'DOC-11-MA-0008.pdf': {
    title: 'DOC-11-MA-0008',
    pages: [
      ['Confidential and proprietary', '# Hydraulic Accumulator Servicing', 'Document No. DOC-11-MA-0008'],
      ['Precharge the accumulator to 1500 psi with dry nitrogen.'],
    ],
  },
  'DOC-25-MA-0101.pdf': {
    title: '',
    pages: [
      ['# Complete Toilet Module', 'Component maintenance manual'],
      ['Compact system description', 'The compact system flushes with a vacuum.'],
      ['Compact system removal', 'Disconnect the compact system from the waste line.'],
      ['Compact system installation', 'Install the compact system and test the flush.'],
    ],
  },
  'broken.pdf': 'this is not a PDF',
};

/** Writes the sample manuals into dir. @param {string} dir @param {typeof MANUALS} [set] */
export function writeManuals(dir, set = MANUALS) {
  for (const [path, m] of Object.entries(set)) {
    const file = join(dir, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, typeof m === 'string' ? m : makePdf(m.pages, m.title));
  }
}
