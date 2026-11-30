/** Internal eligibility predicate; does not grant publication or media rights. */
export interface CampaignEligibility {
  state: string;
  validFrom: string | null;
  validTo: string | null;
  mediaApproved: boolean;
  categoryEligible: boolean;
}

function parseInstant(value: string): number {
  const match = /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.exec(value);
  if (!match) return NaN;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (month < 1 || month > 12 || day < 1 || day > days[month - 1]) return NaN;
  return Date.parse(value);
}

export function isPublicCampaignEligible(campaign: CampaignEligibility, now: Date): boolean {
  const at = now.getTime();
  const start = campaign.validFrom === null ? -Infinity : parseInstant(campaign.validFrom);
  const end = campaign.validTo === null ? Infinity : parseInstant(campaign.validTo);
  return campaign.state === 'PUBLISHED' && campaign.mediaApproved === true && campaign.categoryEligible === true
    && Number.isFinite(at) && !Number.isNaN(start) && !Number.isNaN(end)
    && start < end && start <= at && at < end;
}
