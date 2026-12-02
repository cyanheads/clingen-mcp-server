/** @fileoverview ClinGen dosage score vocabularies for FTP and the web export. */

/** Official source labels by categorical score, in evidence-grade order. */
export const dosageScores = [
  {
    code: '0',
    canonical_label: 'No evidence available',
    ftp_label: 'No evidence available',
    web_hi_label: 'No Evidence for Haploinsufficiency',
    web_ts_label: 'No Evidence for Triplosensitivity',
  },
  {
    code: '1',
    canonical_label: 'Little evidence for dosage pathogenicity',
    ftp_label: 'Little evidence for dosage pathogenicity',
    web_hi_label: 'Little Evidence for Haploinsufficiency',
    web_ts_label: 'Little Evidence for Triplosensitivity',
  },
  {
    code: '2',
    canonical_label: 'Some evidence for dosage pathogenicity',
    ftp_label: 'Some evidence for dosage pathogenicity',
    web_hi_label: 'Emerging Evidence for Haploinsufficiency',
    web_ts_label: 'Emerging Evidence for Triplosensitivity',
  },
  {
    code: '3',
    canonical_label: 'Sufficient evidence for dosage pathogenicity',
    ftp_label: 'Sufficient evidence for dosage pathogenicity',
    web_hi_label: 'Sufficient Evidence for Haploinsufficiency',
    web_ts_label: 'Sufficient Evidence for Triplosensitivity',
  },
  {
    code: '30',
    canonical_label: 'Associated with an autosomal recessive phenotype',
    ftp_label: 'Gene associated with autosomal recessive phenotype',
    web_hi_label: 'Gene Associated with Autosomal Recessive Phenotype',
    web_ts_label: 'Gene Associated with Autosomal Recessive Phenotype',
  },
  {
    code: '40',
    canonical_label: 'Dosage sensitivity unlikely',
    ftp_label: 'Dosage sensitivity unlikely',
    web_hi_label: 'Dosage Sensitivity Unlikely for Haploinsufficiency',
    web_ts_label: 'Dosage Sensitivity Unlikely for Triplosensitivity',
  },
  {
    code: '-1',
    canonical_label: 'Not yet evaluated',
    ftp_label: 'Not yet evaluated',
    web_hi_label: 'Not yet evaluated',
    web_ts_label: 'Not yet evaluated',
  },
] as const;

/** Convert exact FTP spellings to normalized categorical scores. */
export function dosageCode(raw: string): string {
  return raw.toLowerCase() === 'not yet evaluated' ? '-1' : raw;
}

/** Find a currently defined score description. */
export function dosageLabel(code: string | null): string | null {
  return dosageScores.find((row) => row.code === code)?.canonical_label ?? null;
}
