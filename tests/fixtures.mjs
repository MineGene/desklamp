// Sample manuals for the tests, written as real (tiny) PDFs.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/**
 * A minimal PDF: each page is lines of Helvetica text. A line starting "# " is a 20 pt heading,
 * "#26 " a 26 pt one. Bookmarks are [title, page, depth].
 * @param {string[][]} pages @param {string} title @param {[string, number, number][]} [bookmarks] @returns {Buffer}
 */
export function makePdf(pages, title, bookmarks = []) {
  const esc = (/** @type {string} */ s) => s.replace(/[\\()]/g, (c) => `\\${c}`);
  const objs = ['<< /Type /Catalog /Pages 2 0 R >>', '', '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>'];
  const kids = [];
  for (const lines of pages) {
    const line = (/** @type {string} */ l) => {
      const h = l.match(/^#(\d*) /);
      return h ? `/F1 ${h[1] || 20} Tf (${esc(l.slice(h[0].length))}) Tj T* /F1 11 Tf` : `(${esc(l)}) Tj T*`;
    };
    const body = `BT /F1 11 Tf 22 TL 50 790 Td ${lines.map(line).join(' ')} ET`;
    objs.push(`<< /Length ${Buffer.byteLength(body, 'latin1')} >>\nstream\n${body}\nendstream`);
    objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R >> >> /Contents ${objs.length} 0 R >>`);
    kids.push(`${objs.length} 0 R`);
  }
  objs[1] = `<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${kids.length} >>`;
  if (bookmarks.length) {
    // Top-level bookmarks with their children nested under the nearest shallower one.
    const root = objs.push('') ;
    const ids = bookmarks.map((_, i) => root + 1 + i);
    const parentOf = bookmarks.map((b, i) => { for (let j = i - 1; j >= 0; j--) if (bookmarks[j][2] < b[2]) return ids[j]; return root; });
    const kidsOf = (/** @type {number} */ p) => ids.filter((_, i) => parentOf[i] === p);
    bookmarks.forEach(([t, page], i) => {
      const sib = kidsOf(parentOf[i]), k = sib.indexOf(ids[i]), mine = kidsOf(ids[i]);
      objs.push(`<< /Title (${esc(t)}) /Parent ${parentOf[i]} 0 R /Dest [${kids[page - 1]} /Fit]${k > 0 ? ` /Prev ${sib[k - 1]} 0 R` : ''}${k < sib.length - 1 ? ` /Next ${sib[k + 1]} 0 R` : ''}${mine.length ? ` /First ${mine[0]} 0 R /Last ${mine.at(-1)} 0 R /Count ${mine.length}` : ''} >>`);
    });
    const top = kidsOf(root);
    objs[root - 1] = `<< /Type /Outlines /First ${top[0]} 0 R /Last ${top.at(-1)} 0 R /Count ${top.length} >>`;
    objs[0] = `<< /Type /Catalog /Pages 2 0 R /Outlines ${root} 0 R >>`;
  }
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

/** @type {Record<string, {title: string, pages: string[][], bookmarks?: [string, number, number][]} | string>} */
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
      ['Seat lapping procedure.', 'The compact seat is not covered here.'],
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
      ['#14 2 Precharge', 'Precharge the accumulator to 1500 psi with dry nitrogen.'],
    ],
  },
  'DOC-25-MA-0101.pdf': {
    title: '',
    pages: [
      ['#26 XY MU', '# Component Maintenance Manual', '# Complete Toilet Module', 'Document No. DOC-25-MA-0101', 'DOC-25-MA-0101 B 1/4'],
      ['Compact system description', 'The compact system flushes with a vacuum.', 'DOC-25-MA-0101 B 2/4'],
      ['Compact system removal', 'Disconnect the compact system from the waste line.', 'DOC-25-MA-0101 B 3/4'],
      ['Compact system installation', 'Install the compact system and test the flush.', 'DOC-25-MA-0101 B 4/4'],
    ],
    bookmarks: [['1 Description', 2, 0], ['2 Maintenance', 3, 0], ['2.1 Removal', 3, 1], ['2.2 Installation', 4, 1]],
  },
  'DOC-07-FO-0004.pdf': {
    title: '',
    pages: [['# Daily Cleaning Check Form', 'Cleaning start time and finish time', 'DOC-07-FO-0004 A 1/1']],
  },
  'Pump Servicing.pdf': {
    title: 'Pump Servicing',
    pages: Array.from({ length: 6 }, (_, i) => [
      'Uncontrolled when printed', 'Property of Example Corporation',
      i ? `Servicing step ${i}: ${['', 'drain the tank', 'tighten the manifold bolts', 'fit the new gasket', 'refill the tank', 'run the pump'][i]}.` : 'Pump Servicing',
      `Copyright Example Corporation page ${i + 1}`,
    ]),
  },
  'Chapter Guide.pdf': {
    title: '',
    pages: [
      ['#26 Quartz Calibrator Guide', 'Rev. D'],
      ['#16 Chapter 1: Quartz setup', 'Mount the calibrator on the bench.'],
      ['#16 Chapter 2: Quartz alignment', 'Align the calibrator with the reference mark.'],
    ],
  },
  'Contents Cover.pdf': {
    title: 'Quartz Reference Handbook',
    pages: [['#20 Contents', 'Introduction to the reference handbook']],
  },
  'Path Title.pdf': {
    title: 'C:\\Docs\\draft.docx',
    pages: [['Appendix data tables for the reference handbook']],
  },
  'Numbered Pages.pdf': {
    title: 'Numbered Pages',
    pages: Array.from({ length: 5 }, (_, i) => [`Gauge ${['alpha', 'bravo', 'charlie', 'delta', 'echo'][i]} procedure`, `Body line ${['one', 'two', 'three', 'four', 'five'][i]}`, `- ${i + 3} -`]),
  },
  'Service Guide.pdf': {
    title: 'Service Guide',
    pages: Array.from({ length: 6 }, (_, i) => [
      'Unauthorised copying, use or disclosure of this document without', 'prior written authorisation from Example Corporation is', 'strictly prohibited', 'Printed copies are uncontrolled', `Service Guide ${i + 1}`,
      ...(i === 3
        ? ['11.1 Widget Replacement', 'DANGER!', 'Stored power supply energy can injure. Follow the', 'approved procedure.', 'Isolate the power supply.', 'Remove the widget cover screws.', 'Lift out the widget assembly.']
        : [`${i + 1}.0 Overview ${['', 'alpha', 'beta', 'gamma', 'delta', 'epsilon'][i]}`, 'General notes only.']),
      'Example Corporation, 1 Main Street', 'Document SG-01 revision B', 'Subject to export control', `page ${i + 1} of 6`,
    ]),
  },
  'Cover Form.pdf': {
    title: 'Untitled',
    pages: [['#26 Valve Overhaul Revision C', 'Cover form'], ['Spindle valve reseating steps']],
  },
  'Junk Bookmarks.pdf': {
    title: 'Junk Bookmarks',
    pages: [['#26 Junk Bookmarks Guide', 'Intro line'], ['Turbine casing inspection steps']],
    bookmarks: [['[NOTE]', 1, 0], ['3.', 1, 0], ['Overview', 1, 0], ['Casing Inspection', 2, 0]],
  },
  'Split Headings.pdf': {
    title: 'Split Headings',
    pages: [['#26 Split Headings Guide', 'Intro line'], ['#16 3.', '#16 Gasket Removal', 'Loosen the manifold clamps.'], ['#16 4.', '#16 Gasket Fitting', 'Seat the new manifold gasket.']],
  },
  'Fraction Footer.pdf': {
    title: 'Fraction Footer',
    pages: Array.from({ length: 6 }, (_, i) => [`Sensor flange calibration ${['one', 'two', 'three', 'four', 'five', 'six'][i]}`, 'Body line', `FX-01 B ${i + 3}/20`]),
  },
  'Scanned Sheet.pdf': {
    title: 'Scanned Sheet',
    pages: [[''], ['']],
  },
  'broken.pdf': 'this is not a PDF',
};

/** Writes the sample manuals into dir. @param {string} dir @param {typeof MANUALS} [set] */
export function writeManuals(dir, set = MANUALS) {
  for (const [path, m] of Object.entries(set)) {
    const file = join(dir, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, typeof m === 'string' ? m : makePdf(m.pages, m.title, m.bookmarks));
  }
}
