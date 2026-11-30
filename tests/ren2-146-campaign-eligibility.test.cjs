'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { isPublicCampaignEligible } = require('../dist/modules/campaigns/campaign-eligibility');
const campaign = { state: 'PUBLISHED', validFrom: '2026-11-01T00:00:00.000Z', validTo: '2026-12-01T00:00:00.000Z', mediaApproved: true, categoryEligible: true };
test('public visibility uses a half-open effective window', () => {
  assert.equal(isPublicCampaignEligible(campaign, new Date('2026-11-01T00:00:00.000Z')), true);
  assert.equal(isPublicCampaignEligible(campaign, new Date('2026-10-31T23:59:59.999Z')), false);
  assert.equal(isPublicCampaignEligible(campaign, new Date('2026-12-01T00:00:00.000Z')), false);
});
test('draft and unapproved media never become public', () => {
  const now = new Date('2026-11-15T00:00:00.000Z');
  assert.equal(isPublicCampaignEligible({...campaign, state:'DRAFT'}, now), false);
  assert.equal(isPublicCampaignEligible({...campaign, mediaApproved:false}, now), false);
  assert.equal(isPublicCampaignEligible({...campaign, validFrom:'invalid'}, now), false);
  assert.equal(isPublicCampaignEligible(campaign, new Date('invalid')), false);
});

test('open-ended schedules follow V8 and inactive categories never display', () => {
  const now = new Date('2026-11-15T00:00:00.000Z');
  assert.equal(isPublicCampaignEligible({...campaign, validFrom:null, validTo:null}, now), true);
  assert.equal(isPublicCampaignEligible({...campaign, validTo:null}, now), true);
  assert.equal(isPublicCampaignEligible({...campaign, categoryEligible:false}, now), false);
});

test('invalid calendar dates and reversed windows fail closed', () => {
  const now = new Date('2026-03-15T00:00:00.000Z');
  assert.equal(isPublicCampaignEligible({...campaign, validFrom:'2026-02-30T00:00:00.000Z'}, now), false);
  assert.equal(isPublicCampaignEligible({...campaign, validFrom:'2026-03-02T00:00:00.000Z', validTo:'2026-03-01T00:00:00.000Z'}, now), false);
});
