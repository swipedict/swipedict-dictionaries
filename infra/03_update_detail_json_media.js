import fsPromises from 'fs/promises';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';

const LOG_PREFIX = '[LinkMedia-03]';
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DICTIONARIES_ROOT = path.resolve(__dirname, '..');
const DIST_DIR = path.join(DICTIONARIES_ROOT, 'dist');
const PACKAGES_DIR = path.join(DICTIONARIES_ROOT, 'packages');
const MEDIA_DIR = path.join(DIST_DIR, 'media');

// Optional: point MEDIA_INDEX at a JSON file mapping dictId -> [filenames]
// so we don't need the actual audio files on disk (used in CI).
const MEDIA_INDEX_PATH = process.env.MEDIA_INDEX ? path.resolve(process.env.MEDIA_INDEX) : null;
const mediaIndex = MEDIA_INDEX_PATH && fs.existsSync(MEDIA_INDEX_PATH)
    ? JSON.parse(fs.readFileSync(MEDIA_INDEX_PATH, 'utf-8'))
    : null;
if (mediaIndex) console.log(`${LOG_PREFIX} Using media index: ${MEDIA_INDEX_PATH}`);

const WRITE_CHANGES = true;

// The app keeps every clip it has played or prefetched in Cache Storage keyed by URL, with no
// expiry, and the server lets browsers cache audio for two days. A clip re-recorded under the
// same filename (694 headwords on 2026-12-06, which v2 had read as English) would therefore
// never reach a device that had it already. A short content hash in the URL changes exactly
// when the audio does, so changed clips are fetched once and unchanged ones stay cached.
const versionCache = new Map();
function audioVersion(audioDir, audioFile) {
    const fullPath = path.join(audioDir, audioFile);
    if (!versionCache.has(fullPath)) {
        let version = null;
        // Not staged (CI links from a media index without the files): no hash, plain URL.
        try { version = crypto.createHash('md5').update(fs.readFileSync(fullPath)).digest('hex').slice(0, 8); } catch { /* keep null */ }
        versionCache.set(fullPath, version);
    }
    return versionCache.get(fullPath);
}

function getAudioFiles(audioDir, dictId) {
    if (mediaIndex && mediaIndex[dictId]) return mediaIndex[dictId];
    if (!fs.existsSync(audioDir)) return [];
    return fs.readdirSync(audioDir);
}

// A word owns <base>.opus, <base>-example-N.opus and <base>_etymology.opus, nothing else. A plain
// prefix test also gave "geld" the clips of geld-abheben, geldautomat and so on, and the index takes
// the first one: 30 German headwords played another word's recording (2026-12-18 to 2026-12-19).
const CLIP_SUFFIX = /^(-example-\d+|_etymology)?\.opus$/;
function belongsTo(audioFile, baseFilename) {
    return audioFile.startsWith(baseFilename) && CLIP_SUFFIX.test(audioFile.slice(baseFilename.length));
}

// Example clips are numbered after the entry they were recorded for. Two German words that share a
// Romanian one ("Dose" and "Kiste": cutie) each have their own sentences, so for a parent's clip the
// number says nothing: 1,055 examples of 242 words played another sentence (until 2026-12-27). What
// was said decides: letters and digits must agree, punctuation may differ.
const spoken = text => (text ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

function readParentExamples(packageId, baseFilename) {
    try {
        return JSON.parse(fs.readFileSync(path.join(PACKAGES_DIR, packageId, `${baseFilename}.json`), 'utf-8')).examples ?? [];
    } catch (error) {
        console.error(`  -> ❌ ERROR reading parent ${packageId}/${baseFilename}:`, error.message);
        return [];
    }
}

/** parentExamples: only for a parent's clips, the sentences these were recorded from. */
function linkAudio(detailData, audioDir, urlPrefix, baseFilename, jsonPathType, lang, dictId, parentExamples = null) {
    let linksAdded = 0;
    const allFiles = getAudioFiles(audioDir, dictId);
    if (allFiles.length === 0) return 0;

    try {
        const matchingFiles = allFiles.filter(f => belongsTo(f, baseFilename));

        if (matchingFiles.length > 0) {
           // console.log(`    -> Found ${matchingFiles.length} audio file(s) for "${baseFilename}"`);
            if (!detailData.media) detailData.media = {};
            if (!detailData.media.audio) detailData.media.audio = [];

            let exampleTextField = 'sourceText';
            if (jsonPathType.startsWith('target.')) {
                exampleTextField = 'targetText';
            } else if (jsonPathType.startsWith('data.')) {
                exampleTextField = 'text';
            }

            for (const audioFile of matchingFiles) {
                let currentJsonPath = jsonPathType;
                if (audioFile.includes('-example-')) {
                    let exampleIndex = parseInt(audioFile.split('-example-')[1], 10) - 1;
                    if (parentExamples) {
                        const said = spoken(parentExamples[exampleIndex]?.text);
                        exampleIndex = said ? (detailData.examples ?? []).findIndex(e => spoken(e[exampleTextField]) === said) : -1;
                    }
                    const example = detailData.examples?.[exampleIndex];
                    if (example && example[exampleTextField]) {
                        currentJsonPath = `examples.${exampleIndex}.${exampleTextField}`;
                    } else continue;
                } else if (audioFile.includes('_etymology')) {
                    const side = jsonPathType.split('.')[0]; // 'target', 'source', or 'data'
                    currentJsonPath = `${side}.etymology`;
                }
                const version = audioVersion(audioDir, audioFile);
                const audioUrl = `${urlPrefix}/${audioFile}${version ? `?v=${version}` : ''}`;
                if (!detailData.media.audio.some(a => a.url === audioUrl)) {
                    // This object now perfectly matches your schema
                    detailData.media.audio.push({
                        path: currentJsonPath,
                        url: audioUrl,
                        lang: lang
                    });
                    linksAdded++;
                }
            }
        }
    } catch (error) {
        console.error(`    -> ❌ ERROR during audio search in ${audioDir}:`, error);
    }
    return linksAdded;
}

async function processDictionary(dictDistPath) {
    const dictId = path.basename(dictDistPath);
    console.log(`\n--- Processing Dictionary: ${dictId} ---`);

    const detailJsonFiles = (await fsPromises.readdir(dictDistPath)).filter(f => f.endsWith('.json') && !f.startsWith('index-'));

    for (const versionedJsonFile of detailJsonFiles) {
        const detailJsonPath = path.join(dictDistPath, versionedJsonFile);
        
        try {
            const detailData = JSON.parse(await fsPromises.readFile(detailJsonPath, 'utf-8'));
            const jsonFileBaseName = path.parse(versionedJsonFile).name.replace(/-v\d+$/, '');
            let totalLinksForFile = 0;

            const ownAudioDir = path.join(MEDIA_DIR, dictId, 'audio');
            const ownUrlPrefix = `/media/${dictId}/audio`;
            if (detailData.source) {
                totalLinksForFile += linkAudio(detailData, ownAudioDir, ownUrlPrefix, jsonFileBaseName, 'source.headword', detailData.sourceLanguage, dictId);
            } else if (detailData.data) {
                totalLinksForFile += linkAudio(detailData, ownAudioDir, ownUrlPrefix, jsonFileBaseName, 'data.headword', detailData.lang, dictId);
            }

            if (detailData.parent) {
                const parentId = detailData.parent.split('@')[0];
                const parentIdParts = parentId.split('-');
                if (parentIdParts.length >= 3) {
                    const parentPackageId = `${parentIdParts[0]}-${parentIdParts[1]}`;
                    const parentBaseFilename = parentIdParts.slice(2).join('-');
                    const parentAudioDir = path.join(MEDIA_DIR, parentPackageId, 'audio');
                    const parentUrlPrefix = `/media/${parentPackageId}/audio`;
                    totalLinksForFile += linkAudio(detailData, parentAudioDir, parentUrlPrefix, parentBaseFilename, 'target.headword', detailData.targetLanguage, parentPackageId, readParentExamples(parentPackageId, parentBaseFilename));
                }
            }
            
            if (totalLinksForFile > 0 && WRITE_CHANGES) {
                await fsPromises.writeFile(detailJsonPath, JSON.stringify(detailData, null, 2), 'utf-8');
             //   console.log(`  ✅ Saved ${versionedJsonFile} with ${totalLinksForFile} new audio link(s).`);
            }
        } catch (error) {
            console.error(`  -> ❌ ERROR processing ${versionedJsonFile}:`, error.message);
        }
    }
}

async function main() {
    console.log(`\n${LOG_PREFIX} ===== Linking Media to Detail JSONs =====`);
    if (!fs.existsSync(DIST_DIR)) {
        console.error(`\n❌ FATAL: DIST_DIR not found at '${DIST_DIR}'. Ensure script 02 ran successfully.`);
        process.exit(1);
    }
    
    const distFolders = (await fsPromises.readdir(DIST_DIR, { withFileTypes: true }))
        .filter(d => d.isDirectory() && d.name !== 'media');

    for (const dirEntry of distFolders) {
        await processDictionary(path.join(DIST_DIR, dirEntry.name));
    }

    console.log(`\n${LOG_PREFIX} ===== Media Linking Complete =====`);
}

main().catch(err => {
    console.error("FATAL ERROR in main execution:", err);
    process.exit(1);
});