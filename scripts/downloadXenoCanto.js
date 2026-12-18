const fs = require("fs");
const path = require("path");
const { createWriteStream } = require("node:fs");
const { pipeline } = require("node:stream");
const { promisify } = require("node:util");

const streamPipeline = promisify(pipeline);

const CONTRIBUTOR = "drytortuga";
const API_KEY = process.env.XENO_CANTO_API_KEY;
const OUTPUT_DIR = process.env.XENO_CANTO_OUTPUT_DIR;

const DATE_FIELDS = {
	uploaded: "uploaded",
	recorded: "date",
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const sanitize = (value) => value.replace(/[^a-z0-9]+/gi, "-").replace(/^-+|-+$/g, "");

(async () => {

	const sinceDate = process.argv[2];
	const dateFieldArg = process.argv[3] || "uploaded";
	const dateField = DATE_FIELDS[dateFieldArg];

	if (!sinceDate || !/^\d{4}-\d{2}-\d{2}$/.test(sinceDate) || !dateField) {
		console.error(
			`Usage: node downloadDrytortugaXenoCanto.js <since-date YYYY-MM-DD> [${Object.keys(DATE_FIELDS).join("|")}]`
		);
		process.exit(1);
	}

	console.log(
		`---- Downloading xeno-canto files from ${CONTRIBUTOR}, ${dateFieldArg} newer than ${sinceDate} ----`
	);

	fs.mkdirSync(OUTPUT_DIR, { recursive: true });

	const recordings = [];
	let page = 1;
	let numPages = 1;

	do {

		const url = `https://xeno-canto.org/api/3/recordings?query=rec:"${CONTRIBUTOR}"&key=${API_KEY}&page=${page}`;

		const response = await fetch(url);

		if (!response.ok) {
			throw new Error(`Failed to query page ${page}: HTTP ${response.status}`);
		}

		const results = await response.json();

		numPages = parseInt(results.numPages, 10);

		console.log(`page=${page}/${numPages}, results=${results.recordings.length}`);

		recordings.push(...results.recordings);
		page++;

	} while (page <= numPages);

	const matching = recordings
		.filter((recording) => recording[dateField] >= sinceDate)
		.sort((a, b) => a[dateField].localeCompare(b[dateField]));

	console.log(`found ${matching.length} of ${recordings.length} recordings newer than ${sinceDate}`);

	let downloaded = 0;
	let skipped = 0;

	for (let i = 0; i < matching.length; i++) {

		const recording = matching[i];

		const fileType = path.extname(recording["file-name"] || "").replace(".", "") || "wav";
		const filename = `${sanitize(recording.en)}-${recording.id}-${recording.date}.${fileType}`;
		const filePath = path.join(OUTPUT_DIR, filename);

		if (fs.existsSync(filePath)) {
			skipped++;
			continue;
		}

		console.log(
			`i=${i + 1}/${matching.length}, id=${recording.id}, en=${recording.en}, ${dateFieldArg}=${recording[dateField]}`
		);

		const response = await fetch(recording.file || `https://xeno-canto.org/${recording.id}/download`);

		if (!response.ok || !response.body) {
			throw new Error(`${recording.id}: HTTP error! status: ${response.status}`);
		}

		const partPath = `${filePath}.part`;

		await streamPipeline(
			response.body,
			createWriteStream(partPath)
		);

		fs.renameSync(partPath, filePath);

		downloaded++;

		await sleep(300);

	}

	console.log(`downloaded=${downloaded}, skipped=${skipped}, output=${OUTPUT_DIR}`);
	console.log("------------- ALL DONE :) ----------------------");

})();
