/** @fileoverview Synthetic publisher-format inputs for the curation integration suite. */

function tsv(rows: string[][]) {
  return rows.map((row) => row.join('\t')).join('\n');
}

function webCsv(title: string, rows: string[][]) {
  return [title, 'FILE CREATED: 2025-01-01', '+++']
    .map((value) => [value])
    .concat(rows.slice(0, 1), [['+++']], rows.slice(1))
    .map((row) => row.map((value) => `"${value.replaceAll('"', '""')}"`).join(','))
    .join('\n');
}

const report = 'https://search.clinicalgenome.org/kb';
const validityRows = [
  [
    'GENE SYMBOL',
    'GENE ID (HGNC)',
    'DISEASE LABEL',
    'DISEASE ID (MONDO)',
    'MOI',
    'SOP',
    'CLASSIFICATION',
    'ONLINE REPORT',
    'CLASSIFICATION DATE',
    'GCEP',
  ],
  [
    'ALPHA',
    'HGNC:100',
    'Rare, "Alpha" disorder',
    'MONDO:0000001',
    'AD',
    '',
    'Refuted',
    `${report}/gene-validity/CGGV:assertion_1`,
    '2025-01-02',
    'Example Alpha Panel',
  ],
  [
    'ALPHA',
    'HGNC:100',
    'Rare, "Alpha" disorder',
    'MONDO:0000001',
    'AD',
    '8',
    'Definitive',
    `${report}/gene-validity/CGGCIEX:assertion_1`,
    '2025-01-01',
    'Example Alpha Panel',
  ],
  [
    'BETA',
    'HGNC:200',
    'Beta syndrome',
    'MONDO:0000002',
    'AR',
    '8',
    'Limited',
    `${report}/gene-validity/CGGV:assertion_2`,
    '',
    '',
  ],
];

/** Return a changed validity CSV with a repeated full assertion key when requested. */
export function validityCsv(duplicate = false) {
  return webCsv(
    'ClinGen Gene Validity Curations',
    duplicate
      ? [
          ...validityRows,
          [
            'ALPHA',
            'HGNC:100',
            'Alpha duplicate',
            'MONDO:0000001',
            'AD',
            '',
            'Limited',
            `${report}/gene-validity/CGGV:assertion_1`,
            '',
            '',
          ],
        ]
      : validityRows,
  );
}

const evidenceColumns = (name: string) => [
  `${name} Score`,
  `${name} Description`,
  ...Array.from({ length: 6 }, (_, i) => `${name} PMID${i + 1}`),
  `${name} Disease ID`,
];

function dosageTsv(assembly: string, kind: 'gene' | 'region', rows: string[][]) {
  return tsv([
    [`#Genomic Locations are reported on ${assembly}`],
    [
      ...(kind === 'gene' ? ['#Gene Symbol', 'Gene ID'] : ['#ISCA ID', 'ISCA Region Name']),
      'cytoBand',
      'Genomic Location',
      'Date Last Evaluated',
      ...evidenceColumns('Haploinsufficiency'),
      ...evidenceColumns('Triplosensitivity'),
    ],
    ...rows,
  ]);
}

const hi = [
  '30',
  'Gene associated with autosomal recessive phenotype',
  '123',
  '',
  '',
  '',
  '',
  '',
  'MONDO:0000001',
];
const ts = ['40', 'Dosage sensitivity unlikely', '', '', '', '', '', '', ''];
const regionScores = [
  '',
  '',
  '',
  '',
  '',
  '',
  '',
  '',
  '',
  'Not yet evaluated',
  'Not yet evaluated',
  '',
  '',
  '',
  '',
  '',
  '',
  '',
];
const alphaDisease = { label: 'Alpha disorder', preferredMondo: 'MONDO:0000001', omim: '600001' };
const betaDisease = { label: 'Beta syndrome', preferredMondo: 'MONDO:0000002', omim: '600002' };
const genes = [
  { gene: 'OLDALPHA', geneOmim: '610001', diseases: [alphaDisease] },
  { gene: 'BETA', geneOmim: '610002', diseases: [betaDisease] },
];
const descriptors = ['Example variant one', 'Example variant two'];

const outcomes = [
  {
    label: 'Flat outcome',
    severity: '3A',
    likelihood: '2B',
    interventions: [
      {
        label: 'Flat intervention',
        natureOfIntervention: '3C',
        effectiveness: '2D',
        overall: '10AA',
      },
    ],
  },
  {
    label: 'Grouped outcome',
    scoringGroups: [
      {
        label: 'Shared group',
        severity: '1A',
        likelihood: '2A',
        geneDiseaseMembers: [{ gene: 'OLDALPHA', preferredMondo: 'MONDO:0000001' }],
        interventions: [
          {
            label: 'Grouped intervention',
            scoringGroups: [
              {
                label: 'Shared group',
                effectiveness: '3B',
                overall: '10AA',
                geneDiseaseMembers: [{ gene: 'BETA', preferredMondo: 'MONDO:0000002' }],
              },
              { label: 'Second intervention group', overall: '4D' },
            ],
          },
        ],
      },
      { label: 'Second outcome group', likelihood: '0A' },
    ],
  },
];

function curation(label: 'Adult' | 'Pediatric', docId: string, disease: string, fields: object) {
  const iri = `https://actionability.clinicalgenome.org/ac/${docId}`;
  return {
    docId,
    iri,
    disease,
    curationType: docId === 'AC12' ? 'Variant-Condition' : 'Gene-Condition',
    context: {
      [label]: {
        '@id': `https://actionability.clinicalgenome.org/ac/${label}/api/sepio/doc/${docId}`,
        release: { number: '2', date: '2025-01-01' },
        status: { overall: 'Released', stg1: 'Passed' },
        ...fields,
      },
    },
  };
}

function consensus(label: 'Adult' | 'Pediatric', rows: string[][]) {
  return tsv([
    [
      '# docId',
      'context',
      'release',
      'geneOrVariant',
      'geneOmim',
      'disease',
      'omim',
      'mondo',
      'consensusAssertion',
      'curationType',
      'status-assertion',
      'status-overall',
      'status-stg1',
    ],
    ...rows.map(([doc, ...values]) => [doc ?? '', label, ...values]),
  ]);
}

function variant(uuid: string, assertion: string, retracted: string) {
  return [
    'Example variant',
    '25',
    'CA25',
    '',
    'OLDALPHA',
    'Alpha disorder',
    'MONDO:0000001',
    'AD',
    assertion,
    '',
    '',
    '',
    '',
    'Example VCEP',
    '',
    '',
    '2025-01-01',
    retracted,
    `https://erepo.clinicalgenome.org/evrepo/ui/classification/${uuid}`,
    uuid,
  ];
}

/** Native-format bodies keyed by their upstream feed. */
export const sourceBodies = {
  validity: validityCsv(),
  hgnc: tsv([
    ['hgnc_id', 'symbol', 'status', 'prev_symbol', 'alias_symbol', 'entrez_id', 'omim_id'],
    ['HGNC:100', 'ALPHA', 'Approved', 'OLDALPHA', 'SHARED', '10', '610001'],
    ['HGNC:200', 'BETA', 'Approved', '', 'SHARED', '20', '610002'],
    ['HGNC:300', 'GAMMA', 'Approved', '', '', '30', '610003'],
    ['HGNC:400', 'DELTA', 'Approved', '', '', '40', '610004'],
  ]),
  dosage_gene_grch37: dosageTsv('GRCh37', 'gene', [
    ['OLDALPHA', '10', 'Xp22', 'chrX:300-400', '2025-01-01', ...hi, ...ts],
  ]),
  dosage_gene_grch38: dosageTsv('GRCh38', 'gene', [
    ['OLDALPHA', '10', 'Xp22', 'chrX:100-200', '2025-01-01', ...hi, ...ts],
    ['OLDALPHA', '10', 'Xp22', 'chrY:100-200', '2025-01-01', ...hi, ...ts],
    ['BETA', '20', '', 'tbd', '', ...regionScores],
  ]),
  dosage_region_grch37: dosageTsv('GRCh37', 'region', [
    ['ISCA-1', 'Example region', '', 'chrX:400-450', '', ...regionScores],
  ]),
  dosage_region_grch38: dosageTsv('GRCh38', 'region', [
    ['ISCA-1', 'Example region', '', 'chrX:200-250', '', ...regionScores],
  ]),
  dosage_web: webCsv('CLINGEN DOSAGE SENSITIVITY CURATIONS (FULL)', [
    [
      'GENE/REGION',
      'HGNC/ISCA',
      'GRCh37',
      'GRCh38',
      'HAPLOINSUFFICIENCY',
      'TRIPLOSENSITIVITY',
      'ONLINE REPORT',
      'DATE',
    ],
    [
      'ALPHA',
      'HGNC:100',
      '',
      '',
      'Sufficient Evidence for Haploinsufficiency',
      'No Evidence for Triplosensitivity',
      `${report}/gene-dosage/HGNC:100`,
      '2025-01-02',
    ],
    [
      'GAMMA',
      'HGNC:300',
      '',
      '',
      'Dosage Sensitivity Unlikely for Haploinsufficiency',
      '',
      '',
      '2025-01-03',
    ],
  ]),
  mondo_titles: 'MONDO:0000001\tAlpha disorder\n',
  actionability_adult: JSON.stringify([
    curation('Adult', 'AC10', 'Combined disorder review', {
      genes,
      outcomes,
      searchDates: ['2014-07-11', '2019-03-11', '2017-01-01'],
    }),
    curation('Adult', 'AC11', 'Alpha withdrawal', {
      genes: [genes[0]],
      status: { overall: 'Retracted' },
    }),
    curation('Adult', 'AC12', 'Variant condition', {
      variants: [
        {
          id: 'example-variant',
          descriptor: descriptors,
          description: 'Source description',
          diseases: [alphaDisease],
        },
      ],
    }),
    curation('Adult', 'AC13', 'Early rule out disorder', {
      status: { overall: 'Early Rule-out', stg1: 'Insufficient evidence' },
    }),
  ]),
  actionability_pediatric: JSON.stringify([
    curation('Pediatric', 'AC10', 'Pediatric Alpha', { genes: [genes[0]] }),
  ]),
  consensus_adult: consensus('Adult', [
    [
      'AC10',
      '2',
      'OLDALPHA',
      '610001',
      'Alpha disorder',
      '600001',
      'MONDO:0000001',
      'Strong',
      'Gene-Condition',
      'Published',
      'Expert review complete',
      'Passed',
    ],
    [
      'AC10',
      '1',
      'BETA',
      '610002',
      'Beta syndrome',
      '600002',
      'MONDO:0000002',
      'Old consensus',
      'Gene-Condition',
      '',
      '',
      '',
    ],
    [
      'AC12',
      '2',
      descriptors.join(','),
      '',
      'Alpha disorder',
      '600001',
      'MONDO:0000001',
      'Variant consensus',
      'Variant-Condition',
      '',
      '',
      '',
    ],
  ]),
  consensus_pediatric: consensus('Pediatric', [
    [
      'AC10',
      '2',
      'OLDALPHA',
      '610001',
      'Alpha disorder',
      '600001',
      'MONDO:0000001',
      'Assertion Pending',
      'Gene-Condition',
      '',
      '',
      '',
    ],
  ]),
  classifications: tsv([
    [
      'Variation',
      'ClinVar Variation Id',
      'Allele Registry Id',
      'HGVS Expressions',
      'HGNC Gene Symbol',
      'Disease',
      'Mondo Id',
      'Mode of Inheritance',
      'Assertion',
      'Applied Evidence Codes (Met)',
      'Applied Evidence Codes (Not Met)',
      'Summary of interpretation',
      'PubMed Articles',
      'Expert Panel',
      'Guideline',
      'Approval Date',
      'Published Date',
      'Retracted',
      'Evidence Repo Link',
      'Uuid',
    ],
    variant('00000000-0000-4000-8000-000000000001', 'Pathogenic', 'false'),
    variant('00000000-0000-4000-8000-000000000002', 'Benign', 'true'),
  ]),
};
