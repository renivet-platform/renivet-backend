'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const sharp = require('sharp');
const { prepareCampaignImage } = require('../dist/modules/campaigns/campaign-image');
const clean = {isConfigured: () => true, scan: async () => 'CLEAN'};
test('a clean valid raster is converted to a safe public derivative', async () => {
  const image = await sharp({create:{width:16,height:8,channels:3,background:'white'}}).png().toBuffer();
  const result = await prepareCampaignImage(image, clean);
  assert.equal(result.mimeType, 'image/webp');
  assert.equal((await sharp(result.bytes).metadata()).format, 'webp');
});
test('invalid, unscanned and infected inputs are rejected', async () => {
  const image = await sharp({create:{width:16,height:8,channels:3,background:'white'}}).png().toBuffer();
  await assert.rejects(prepareCampaignImage(Buffer.from('<svg/>'), clean));
  await assert.rejects(prepareCampaignImage(image, {isConfigured:()=>false, scan:async()=> 'CLEAN'}));
  await assert.rejects(prepareCampaignImage(image, {isConfigured:()=>true, scan:async()=> 'INFECTED'}));
  await assert.rejects(prepareCampaignImage(image, {isConfigured:()=>true, scan:async()=> {throw new Error('unavailable');}}));
});
