import type { CampaignFiling } from '../../shared/contracts.ts';

/**
 * The one rule for what amends a campaign. Any other filing is an initial, which states everything anew. The parser reads a missing number as 0, and some amendments carry
 * the form type of an initial. In a file of its own, free of Node imports, because the web labels need it too.
 */
export const isCampaignAmendment = ({ formType, amendmentNo }: Pick<CampaignFiling, 'formType' | 'amendmentNo'>): boolean =>
  formType === 'SCHEDULE 13D/A' || amendmentNo >= 1;
