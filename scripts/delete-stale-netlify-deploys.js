#!/usr/bin/env node

/**
 * Delete stale Netlify deployments that still reference Uploadcare.
 *
 * Netlify never deletes old production deployments. Each one stays publicly
 * reachable at https://<deploy_id>--<site>.netlify.app, and the ones from the
 * Uploadcare era still contain <img src="https://ucarecdn.com/..."> tags.
 * Every crawler that visits one of those old URLs re-requests the images from
 * Uploadcare, which is what keeps the Uploadcare capacity emails coming.
 *
 * Usage:
 *   node scripts/delete-stale-netlify-deploys.js            # dry run (default)
 *   node scripts/delete-stale-netlify-deploys.js --execute  # actually delete
 *
 * Requires a Netlify personal access token with access to the site:
 *   export NETLIFY_AUTH_TOKEN="..."
 *   (create one at https://app.netlify.com/user/settings/applications)
 *
 * Options:
 *   --site <id|name>   Netlify site id or name (default: slarg)
 *   --execute          perform the deletions (without it, nothing is changed)
 */

require('dotenv').config();

const NETLIFY_API = 'https://api.netlify.com/api/v1';
const DEFAULT_SITE = 'slarg';
const SITE_ID = '6f7ee00e-a8bd-429a-b92a-511c665c4b5b';

// Paths that are likely to contain images on any given deployment.
const PROBE_PATHS = ['/people/', '/calendar-activites/', '/'];

const CONCURRENCY = 12;

const UPLOADCARE = /https?:\/\/ucarecdn\.com\//i;

function parseArgs() {
	const args = process.argv.slice(2);
	const siteIndex = args.indexOf('--site');
	return {
		execute: args.includes('--execute'),
		site: siteIndex !== -1 && args[siteIndex + 1] ? args[siteIndex + 1] : DEFAULT_SITE,
	};
}

const { execute, site } = parseArgs();
const token = process.env.NETLIFY_AUTH_TOKEN;

async function netlify(path, options = {}) {
	const headers = { 'Content-Type': 'application/json' };
	if (token) headers.Authorization = `Bearer ${token}`;
	const res = await fetch(`${NETLIFY_API}${path}`, { ...options, headers });
	if (!res.ok) {
		const body = await res.text().catch(() => '');
		throw new Error(`Netlify API ${res.status} on ${path}: ${body.slice(0, 200)}`);
	}
	return res;
}

async function getSite() {
	if (site === DEFAULT_SITE || site === SITE_ID) return SITE_ID;
	const res = await netlify(`/sites/${site}`);
	const json = await res.json();
	return json.id;
}

async function listDeploys(siteId) {
	const deploys = [];
	for (let page = 1; page <= 20; page++) {
		const res = await netlify(`/sites/${siteId}/deploys?per_page=100&page=${page}`);
		const batch = await res.json();
		if (!Array.isArray(batch) || batch.length === 0) break;
		deploys.push(...batch);
	}
	return deploys;
}

// A deployment is "stale" if any of its pages still contain Uploadcare URLs.
async function findUploadcareUrls(deployId) {
	const host = `${deployId}--slarg.netlify.app`;
	const found = new Set();
	for (const path of PROBE_PATHS) {
		let res;
		try {
			res = await fetch(`https://${host}${path}`, { redirect: 'follow' });
		} catch (e) {
			continue;
		}
		if (!res.ok) continue;
		const html = await res.text();
		for (const match of html.match(/https?:\/\/ucarecdn\.com\/[^\s"'\\)<>]+/gi) || []) {
			found.add(match);
		}
	}
	return [...found];
}

async function deleteDeploy(deployId) {
	await netlify(`/deploys/${deployId}`, { method: 'DELETE' });
}

(async () => {
	const siteId = await getSite();

	const siteRes = await netlify(`/sites/${siteId}`);
	const siteJson = await siteRes.json();
	const currentDeployId = siteJson.published_deploy && siteJson.published_deploy.id;

	console.log(`Netlify site : ${siteJson.name} (${siteId})`);
	console.log(`Current prod : ${currentDeployId || '(unknown)'}`);
	console.log(`Mode         : ${execute ? 'DELETE' : 'dry run'}`);
	if (execute && !token) {
		console.error('\nERROR: NETLIFY_AUTH_TOKEN is not set. Aborting.');
		process.exit(1);
	}
	console.log('');

	const deploys = await listDeploys(siteId);
	console.log(`Found ${deploys.length} deployment records. Checking each one...\n`);

	const stale = [];
	let done = 0;
	for (let i = 0; i < deploys.length; i += CONCURRENCY) {
		const batch = deploys.slice(i, i + CONCURRENCY);
		const results = await Promise.all(
			batch.map(async (deploy) => {
				if (deploy.id === currentDeployId) return null;
				const urls = await findUploadcareUrls(deploy.id);
				return urls.length ? { deploy, urls } : null;
			})
		);
		for (const result of results) {
			done++;
			if (!result) continue;
			stale.push(result);
			console.log(
				`  STALE  ${result.deploy.id}  ${(result.deploy.created_at || '').slice(0, 10)}  ` +
					`${result.urls.length} ucarecdn URL(s)`
			);
		}
		if (done % 60 === 0) console.log(`  ...checked ${done}/${deploys.length}`);
	}

	console.log(`\n${stale.length} deployment(s) still reference Uploadcare.`);

	if (!execute) {
		console.log('\nDry run - nothing was changed. Re-run with --execute to delete them.');
		console.log('');
		console.log('Note: the Netlify API only returns the most recent ~289 deployment records');
		console.log('for this site (back to 2026-04-17). Deployments from the Uploadcare era');
		console.log('before that date may still be reachable at their <deploy_id>--slarg.netlify.app');
		console.log('URL even though they no longer have a record here. Deleting the Uploadcare');
		console.log('project is the only way to guarantee those stop counting as traffic.');
		return;
	}

	let deleted = 0;
	let failed = 0;
	for (const { deploy } of stale) {
		try {
			await deleteDeploy(deploy.id);
			deleted++;
			console.log(`  DELETED ${deploy.id}`);
		} catch (e) {
			failed++;
			console.error(`  FAILED  ${deploy.id}: ${e.message}`);
		}
	}

	console.log(`\nDeleted ${deleted} deployment(s), ${failed} failure(s).`);

	// Verify a couple of them are actually offline now.
	const sample = stale.slice(0, 3);
	for (const { deploy } of sample) {
		const host = `${deploy.id}--slarg.netlify.app`;
		try {
			const res = await fetch(`https://${host}/`, { redirect: 'follow' });
			console.log(`  verify ${deploy.id} -> HTTP ${res.status}`);
		} catch (e) {
			console.log(`  verify ${deploy.id} -> unreachable`);
		}
	}
})().catch((e) => {
	console.error(e);
	process.exit(1);
});
