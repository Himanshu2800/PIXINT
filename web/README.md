# PIXINT Web

Static Vercel edition of PIXINT. Image files are read and analyzed in each visitor's browser; PIXINT does not upload or persist evidence. The original Python/Flask app remains the local case-management edition.

## Browser analysis

- Persistent application navigation and responsive evidence, viewer, and inspector layout
- Separate in-app page views for Workspace, Evidence, Image Analysis, Metadata, Comparison, History, and Reports; page switches keep the current session and do not scroll through one long screen
- Signature, file-size, and decoded-image validation with clear local analysis stages
- Evidence thumbnails, dimensions, per-file removal, and session counts
- Image zoom, pan, and fit controls
- Searchable, collapsible metadata groups with copy-to-clipboard
- In-tab analysis history and active-image or whole-session JSON export

- SHA-256 file integrity hash, MD5 file identity hash, and 64-bit perceptual hash with queued-image Hamming-distance comparison
- Hover magnifier with local auto-contrast and histogram-equalization options
- Sampled RGB histogram, luminance, tonal deviation, entropy, edge response, and clipping
- EXIF, IPTC, XMP, GPS coordinates with an OpenStreetMap link, and embedded thumbnail extraction/comparison
- JPEG marker map, scan count, frame dimensions, progressive indicator, and quantization table characteristics
- JPEG recompression residual (ELA-style comparison)
- Clone detection using normalized block-DCT feature similarity and repeated-region highlights
- High-pass noise residual visualization and robust noise-scale summary
- RGB principal component analysis and component projections
- Sobel edge magnitude visualization
- Interactive black/white Level Sweep
- C2PA Content Credentials inspection and manifest validation details
- Metadata/C2PA AI provenance markers and optional Community Forensics image-classification model
- JSON report export with the available measurements and tool results

ExifReader, the Content Authenticity Initiative C2PA browser SDK, and the optional Transformers.js AI model load from jsDelivr/Hugging Face when needed. These are code/model downloads; selected image evidence is processed in the browser and is not uploaded. The optional AI model downloads about 25 MB on first use. C2PA remote-manifest retrieval and OCSP lookups are disabled. Closing or refreshing the tab clears the evidence queue.

Missing metadata, credentials, or AI markers do not prove an image is original or human-made. Hashes identify file bytes or visual similarity; GPS tags can be changed; and statistical/learned model outputs are leads, not authenticity verdicts.

