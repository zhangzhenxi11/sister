import { processImage } from '../api/services/multimodal.js';
const file = process.argv[2];
if (!file) throw new Error('image path required');
const result = await processImage(file);
console.log(JSON.stringify({ contentLength: result.content.length, summaryLength: result.summary?.length || 0, preview: result.content.slice(0, 160) }, null, 2));
