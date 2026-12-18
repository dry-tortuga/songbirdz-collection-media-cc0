const fs = require("fs");
const path = require("path");
const NodeID3 = require("node-id3");

const AUDIO_LIBRARY_DIR = path.join(__dirname, "audio-library");

const COLLECTIONS = [
	{ name: "0-picasso-genesis", number: 0 },
	{ name: "1-deep-blue", number: 1 },
	{ name: "2-small-and-mighty", number: 2 },
	{ name: "3-night-and-day", number: 3 },
	{ name: "4-fire-and-ice", number: 4 },
	{ name: "5-predator-and-prey", number: 5 },
	{ name: "6-love-birds", number: 6 },
	{ name: "7-hatchlings", number: 7 },
	{ name: "8-masters-of-disguise", number: 8 },
	{ name: "9-final-migration", number: 9 },
];

const COLLECTION_SIZE = 1000;

const SEED_METADATA_PATHS = [
	path.join(__dirname, "../songbirdz-collection-backend/server/constants/audio-metadata.json"),
];

const ENV_PATHS = [
	path.join(__dirname, ".env"),
	path.join(__dirname, "../songbirdz-collection-backend/.env.development"),
	path.join(__dirname, "../songbirdz-collection-backend/.env.production"),
];

const getApiKey = () => {

	if (process.env.XENO_CANTO_API_KEY) {
		return process.env.XENO_CANTO_API_KEY.trim();
	}

	for (const envPath of ENV_PATHS) {

		if (!fs.existsSync(envPath)) {
			continue;
		}

		const line = fs.readFileSync(envPath, "utf8")
			.split(/\r?\n/)
			.find((entry) => /^XENO_CANTO_API_KEY\s*=/.test(entry.trim()));

		if (line) {
			return line.split("=").slice(1).join("=").trim().replace(/^['"]|['"]$/g, "");
		}

	}

	return null;

};

const API_KEY = getApiKey();

const metadataById = new Map();

const buildLibrary = () => {

	const library = new Map();
	const unmatchedFiles = [];

	for (const file of fs.readdirSync(AUDIO_LIBRARY_DIR)) {

		if (!file.endsWith(".mp3")) {
			continue;
		}

		const match = file.match(/^(.+)-(\d+)-(XC\d+)\.mp3$/);

		if (!match) {
			unmatchedFiles.push(file);
			continue;
		}

		const [, species, fileNumber, xcId] = match;

		if (!library.has(species)) {
			library.set(species, []);
		}

		library.get(species).push({
			file,
			fileNumber: parseInt(fileNumber, 10),
			xcId,
		});

	}

	for (const files of library.values()) {
		files.sort((a, b) => a.fileNumber - b.fileNumber);
	}

	if (unmatchedFiles.length > 0) {
		console.warn(`Skipping unrecognized audio-library files:\n${unmatchedFiles.join("\n")}`);
	}

	return library;

};

const loadSeedMetadata = () => {

	const seededByBirdId = {};

	for (const seedPath of SEED_METADATA_PATHS) {

		if (!fs.existsSync(seedPath)) {
			continue;
		}

		const seeded = JSON.parse(fs.readFileSync(seedPath, "utf8"));

		for (const [birdId, metadata] of Object.entries(seeded)) {
			seededByBirdId[birdId] = metadata;
			if (metadata.id && !metadataById.has(String(metadata.id))) {
				metadataById.set(String(metadata.id), metadata);
			}
		}

		break;

	}

	return seededByBirdId;

};

const fetchRecordingMetadata = async (xcId) => {

	const id = String(xcId).replace(/^XC/, "");

	if (metadataById.has(id)) {
		return metadataById.get(id);
	}

	const url = `https://xeno-canto.org/api/3/recordings?query=nr:${id}&key=${API_KEY}`;

	let response;

	for (let attempt = 1; attempt <= 3; attempt++) {

		response = await fetch(url);

		if (response.ok) {
			break;
		}

		if (attempt === 3) {
			throw new Error(`Failed to fetch xeno-canto recording ${id}: HTTP ${response.status}`);
		}

		await new Promise((resolve) => setTimeout(resolve, 1000 * attempt));

	}

	const results = await response.json();

	if (!results.recordings || results.recordings.length !== 1) {
		throw new Error(`Expected 1 recording for XC${id}, got ${results.recordings?.length || 0}`);
	}

	const recording = results.recordings[0];
	const license = recording.lic.split("/").slice(4, 6).join("/");

	const metadata = {
		id: recording.id,
		en: recording.en,
		gen: recording.gen,
		sp: recording.sp,
		rec: recording.rec,
		type: recording.type,
		method: recording.method,
		lic: license,
		q: recording.q,
		description: `The original recording has been modified by the Songbirdz project. Original recording is "XC${recording.id} · ${recording.en} · ${recording.gen} ${recording.sp}" by ${recording.rec}. Available for use under the CC ${license} license (creativecommons.org/licenses/${license}), at www.xeno-canto.org/${recording.id}.`,
	};

	metadataById.set(id, metadata);

	return metadata;

};

const writeAudioTags = (filePath, birdId, metadata) => {

	const result = NodeID3.write({
		title: `Songbirdz #${birdId}: ${metadata.en}`,
		artist: metadata.rec,
		album: "Songbirdz",
		comment: {
			language: "eng",
			text: metadata.description,
		},
	}, filePath);

	if (result !== true) {
		throw new Error(`Failed to write ID3 tags for ${filePath}: ${result}`);
	}

};

const readXcIdFromFile = (filePath) => {

	const tags = NodeID3.read(filePath);
	const comment = typeof tags.comment === "string"
		? tags.comment
		: tags.comment?.text || "";
	const match = comment.match(/XC(\d+)/) || comment.match(/xeno-canto\.org\/(\d+)/);

	if (!match) {
		throw new Error(`Could not determine xeno-canto ID from ${filePath}`);
	}

	return match[1];

};

const copyAudioFile = (sourcePath, destinationPath) => {

	const tempPath = `${destinationPath}.tmp`;

	fs.copyFileSync(sourcePath, tempPath);
	fs.renameSync(tempPath, destinationPath);

};

(async () => {

	if (!API_KEY) {
		throw new Error("Missing XENO_CANTO_API_KEY. Set it in the environment or a .env file.");
	}

	console.log("---- Regenerating audio recordings from audio-library ----");

	const library = buildLibrary();
	const seededByBirdId = loadSeedMetadata();
	const speciesUsage = new Map();

	let totalRegenerated = 0;
	let totalKept = 0;
	let totalSkipped = 0;

	for (const collection of COLLECTIONS) {

		const collectionDir = path.join(__dirname, collection.name);
		const audioDir = path.join(collectionDir, "audio");
		const keyPath = path.join(collectionDir, "key.txt");
		const metadataPath = path.join(collectionDir, "audio-metadata.json");

		const speciesNames = fs.readFileSync(keyPath, "utf8")
			.split(/\r?\n/)
			.filter(Boolean);

		if (speciesNames.length !== COLLECTION_SIZE) {
			throw new Error(`Expected ${COLLECTION_SIZE} species in ${keyPath}, got ${speciesNames.length}`);
		}

		const previousMetadata = fs.existsSync(metadataPath)
			? JSON.parse(fs.readFileSync(metadataPath, "utf8"))
			: {};

		for (const metadata of Object.values(previousMetadata)) {
			if (metadata.id && !metadataById.has(String(metadata.id))) {
				metadataById.set(String(metadata.id), metadata);
			}
		}

		fs.mkdirSync(audioDir, { recursive: true });

		const outputMetadata = {};

		let regenerated = 0;
		let kept = 0;
		let skipped = 0;

		for (let index = 0; index < COLLECTION_SIZE; index++) {

			const species = speciesNames[index];
			const birdId = (collection.number * COLLECTION_SIZE) + index;
			const audioPath = path.join(audioDir, `${birdId}.mp3`);
			const speciesFiles = library.get(species);

			if (speciesFiles && speciesFiles.length > 0) {

				const usage = speciesUsage.get(species) || 0;
				const selected = speciesFiles[usage % speciesFiles.length];

				speciesUsage.set(species, usage + 1);

				const metadata = await fetchRecordingMetadata(selected.xcId);

				copyAudioFile(path.join(AUDIO_LIBRARY_DIR, selected.file), audioPath);
				writeAudioTags(audioPath, birdId, metadata);

				outputMetadata[birdId] = metadata;
				regenerated++;

				continue;

			}

			if (!fs.existsSync(audioPath)) {
				skipped++;
				continue;
			}

			let metadata = previousMetadata[birdId] || seededByBirdId[birdId];

			if (!metadata) {
				const xcId = readXcIdFromFile(audioPath);
				metadata = await fetchRecordingMetadata(xcId);
			}

			outputMetadata[birdId] = metadata;
			kept++;

		}

		fs.writeFileSync(metadataPath, `${JSON.stringify(outputMetadata, null, 2)}\n`);

		console.log(
			`${collection.name}: regenerated=${regenerated}, kept=${kept}, skipped=${skipped}, metadata=${Object.keys(outputMetadata).length}`
		);

		totalRegenerated += regenerated;
		totalKept += kept;
		totalSkipped += skipped;

	}

	const collectionSpecies = new Set();

	for (const collection of COLLECTIONS) {
		fs.readFileSync(path.join(__dirname, collection.name, "key.txt"), "utf8")
			.split(/\r?\n/)
			.filter(Boolean)
			.forEach((species) => collectionSpecies.add(species));
	}

	const unusedLibrarySpecies = [...library.keys()].filter((species) => !collectionSpecies.has(species));

	if (unusedLibrarySpecies.length > 0) {
		console.warn(`Audio-library species not found in any collection:\n${unusedLibrarySpecies.join("\n")}`);
	}

	console.log(
		`done: regenerated=${totalRegenerated}, kept=${totalKept}, skipped=${totalSkipped}`
	);
	console.log("------------- ALL DONE :) ----------------------");

})().catch((error) => {
	console.error(error);
	process.exit(1);
});
