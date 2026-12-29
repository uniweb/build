// @uniweb/build/uwx — zero-dependency .uwx (uwx/1) entity-package toolkit.
//
// `.uwx` is the Uniweb exchange format: a ZIP of a JSON manifest plus one
// JSON file per entity. This module packages a site project or a built
// foundation's schema as a `subtype: entity` .uwx, with stable ids for a
// syncable round trip.
//
//   - the writer        — emitEntityPackage + uuid/zip/manifest primitives
//   - foundation-schema mapper — schema.json -> @uniweb/foundation-schema entity
//   - site mapper        — file site project -> @uniweb/site-content entity
//   - identity           — stable uuids for the syncable round trip

export { mintUuidV7 } from './uuid.js'
export { createZip, readZip } from './zip.js'
// The queries whose records a site's pages show live — what `records` is for.
export { recordQueriesShown } from './shown-records.js'
export {
  sha256Hex,
  toJsonBuffer,
  serializeEntityFile,
  buildManifest,
  computePackageSha256,
  PACKAGE_SHA256_ASSUMPTIONS,
} from './manifest.js'
export { emitEntityPackage } from './package.js'
export { emitEntitySyncPackage, documentSchema } from './entity-document.js'
export {
  FOUNDATION_SCHEMA_TYPE_UUID,
  SITE_CONTENT_TYPE_UUID,
  DATA_SCHEMA_TYPE_UUID,
} from './entity-types.js'
export { localize, LOCALIZED_FIELD_ASSUMPTION } from './localize.js'
export {
  mintResolver,
  sidecarResolver,
  sidecarLookup,
  writeSidecarStore,
  SIDECAR_RELPATH,
} from './identity.js'
export {
  foundationSchemaToEntity,
  emitFoundationSchemaPackage,
} from './foundation-schema.js'
export { documentSourceLocale } from './source-locale.js'
export {
  siteProjectToDocument,
  documentRows,
  emitSiteSyncPackage,
  writeSiteEntityUuid,
  extensionDeclaration,
  isExtensionUrl,
  isSiteRelativeExtensionUrl,
  buildRouteOf,
} from './site.js'
// A `page:` reference read as the runtime reads one — a page's id, else its route — over pages a
// caller lists (`uniweb promote` names a post's page so, on the site as pushed).
export { pageRefIndex } from './page-refs.js'
export {
  resolveQueriesConfig,
  queriesYmlPath,
  QUERIES_YML_RELPATH,
} from './queries-config.js'
// Edits to a YAML file an author wrote — the one editor; files are written through project-writer.js.
export { editYamlText, setYamlKey, setYamlKeyFirst, replaceInYamlList } from './yaml-edit.js'
export { buildFolderEntity,
  collectFolderItemUuids,
  collectHeldEntries,
  collectFolderRecordTypes,
  stampFolderItemUuids
} from './folder.js'
// The identity of a record's list items — banked per record from what a push sent and
// what came back, stamped on the next send.
export {
  recordItemLists,
  harvestRecordItems,
  storedRecordItems,
  stampRecordItems,
  reprintRecordItems
} from './record-items.js'
export {
  recordsToProject,
  declarationsToQueriesYml,
  readSiteFoundationDeclarations,
  folderToFolderYml,
  findRecordFileByUuid,
  indexFolder,
} from './records-project.js'
// Which stored record each of a copy's records is, when its map lost the answer.
export { matchStoredRecords } from './record-identity.js'
// The scope a site's `@/x` refs resolve into — its foundation's. A pull resolves it
// up front and hands it to the synchronous projections above.
export { siteSelfScope } from './self-scope.js'
// What each section type declares its data blocks are — a pull reads a translated block back by it.
export { dataBlockModels } from '../i18n/data-models.js'
// The type a section that names none renders with — a push fills it in, and a pull, handed it up
// front like the scope above, leaves it out of the section's file.
export { siteDefaultSectionType } from '../site/queries-config.js'
// Every place a push reads the site's content from, mounts included — the one answer the CLI's
// committed-content check, a pull's merge and `uniweb status` read (`site-dirs.js`).
export { siteContentRoots } from './site-dirs.js'
// The tree a picture beside a page is keyed in, and the file a key names (`located-media.js`): a pull
// finds a picture where the push read it, a mounted folder's included.
export { siteTree, siteFileOf } from './located-media.js'
export {
  siteInfoToConfig,
  sectionRecordToFile,
  pageSectionsToFiles,
  siteContentDocumentToProject,
  // The file the author keeps a section in (`1-hero.md` holds `hero`) — what a section
  // unit's path names on disk, for a push recording what it delivered.
  existingSectionFile,
  // …and the file a layout unit names on disk (`default/footer.md` holds the `footer.md` place).
  layoutUnitFile,
} from './site-project.js'
export {
  createTranslationCollector,
  writeLocaleTranslations,
  localeFilePath,
} from './locale-sync.js'
export { emitSyncPackages } from './sync-package.js'
// ⚠️ The asset MAP is `sync.json::backends.<origin>.assets` (sync-store.js, below).
// `readAssetMap` / `updateAssetMap` / `refForAssetId` / `ASSET_MAP_FILE` were removed
// on 2026-09-20: a single flat file cannot hold ids minted by more than one backend.
export { restoreAssetRefs, servedFingerprint } from './asset-map.js'
// `sync.json` — what each backend minted, keyed by origin. Absorbs `assets.json`
// above, `site.yml`'s identity keys and three maps out of the sync cache.
export {
  SYNC_STORE_FILE,
  readSyncStore,
  readBackendState,
  listSyncedBackends,
  updateBackendState,
  updateBackendMap,
  setBackendMap,
  carryServed,
  clearBackend,
  clearBackendSections,
  forgetSyncStore,
  refForAssetId,
  normalizeOrigin as normalizeBackendOrigin,
} from './sync-store.js'
// A site's services request — `site.yml::services`, applied over the site's own rows.
export {
  RUNTIME_KEYS,
  readServicesRequest,
  unreadableServices,
  refuseUnreadableServices,
  statedServices,
  heldServices,
  servicesFromDocument,
  sameServiceRow,
} from './services-request.js'
// A site's backend blueprint — `blueprint.yml`, beside `site.yml`: how a backend started from the
// site begins. It rides the `backend` row of the services request.
export {
  BLUEPRINT_FILE,
  readBlueprint,
  blueprintProblems,
  refuseUnreadableBlueprint,
  blueprintWarnings,
  siteBlueprintWarnings,
  siteBlueprintChecks,
  siteDeclaredTypes,
  // An integration line whose mapping doesn't fit its channel, which a push and a build refuse.
  mappingMisfits,
  refuseMisfitMappings,
  // What a push sends and a site holds, compared as a pull compares them: the CLI says from these
  // when a changed file reaches no backend already started from the site.
  blueprintForWire,
  liftBlueprint,
  sameBlueprint,
} from './blueprint.js'
export {
  diffSiteUnits,
  describeSiteDiff,
  computeUnitHashes,
  sectionsChangedSince,
  collectSiteUnits,
  walkSiteUnits,
  collectUnitUuids,
  collectQueryUuids,
  siteItemsByKey,
  stampUnitUuids,
  // Where each page and section sits, apart from what it says: what a copy keeps of its last sync, how
  // the backend's document is paired with ours, and what moved between two.
  arrangementOf,
  movesBetween,
  pairedPaths,
  underOurPaths,
  unitNames,
  nameMoves,
  describeMoves,
  describeStalePlaces,
} from './site-diff.js'
// The pages and sections a developer renamed or moved in the files, told by what they say: a push sends each as
// the one it is (`moved-units.js`).
export { movedUnits } from './moved-units.js'
// What a pull held, and what a push leaves out of it (`held-units.js`).
export { heldUnitsOf, leaveHeldOut } from './held-units.js'
// What a backend that cleans rich text at write removed from a push, read against what was sent.
export { siteContentRemovals, recordRemovals, cleanedRecord } from './cleaned.js'
export {
  recordsToEntities,
  buildRecordEntities,
  filterChanged,
  emitRecordSyncPackage,
  entityContentHash,
} from './records.js'
export { readEntityFile, parseFrontmatter } from './entity-source.js'

// Where a site's records live, and the grammar of that directory — a schema ref to
// its folder and back. ⛔ Allowlist: an export added to `site/entity-pool.js` does
// not reach a caller until it is here.
export {
  poolDirsForSchema,
  schemaForPoolDirs,
  readEntityPool,
  resolveRecordsDir,
  RECORDS_DIR,
} from '../site/entity-pool.js'

// How the folder is organized, so a verb can ask what `records/folder.yml` SAYS without
// re-reading or re-parsing it. ⛔ Note the allowlist: an export added to
// `site/records-config.js` does not reach a caller until it is named here.
export {
  readRecordsConfig,
  FOLDER_YML,
  folderYmlPath,
} from '../site/records-config.js'
export {
  findRecordFile,
  backfillUuid,
  backfillArrayFile,
  backfillBibFile,
  renderEntityDocument,
  backfillEntityUuids,
} from './backfill.js'

// Project writer — the pull-side file-projection primitives (shared with the
// app's site-writer; framework-owned so the public package never depends on the
// private app). See pull-projection.md §3/§10 (P0).
export {
  DEFAULT_RESERVED_FRONTMATTER,
  writeIfChanged,
  resolveSectionFile,
  resolveSectionDir,
  resolveSectionPath,
  writeSectionFile,
  writeSiteConfig,
  writeThemeFile,
  writeRecordFile,
} from './project-writer.js'
// Whether `site.yml::preview` is an author's address — the one test the push, the pull and
// `uniweb snapshot` share.
export { isAuthoredPreview } from './authored-preview.js'

// Registry-publish (names-only) — the document `uniweb register` submits, and the
// schema → @uniweb/data-schema declaration lowering it bundles. `buildRegistryPackage`
// is the foundation publish (foundation + the schemas it renders); `buildSchemaOnlyPackage`
// is the foundation-less variant (only data-schema entities) for a schemas-only package.
export { buildRegistryPackage, buildSchemaOnlyPackage } from './registry-package.js'
export { toDataSchemaDeclaration } from './data-schema.js'

// A registered foundation a project names by catalog ref — a clone's — kept under `.uniweb/` as the
// backend answered for it, so the build, the push and the pull can read its section types.
export {
  registeredFoundationPath,
  readRegisteredFoundation,
  writeRegisteredFoundation,
} from '../site/registered-foundation.js'
export { parseCatalogRef } from '../site/foundation-ref.js'

// Link records — `@uniweb/link`: a file in `records/uniweb/link/` on the file side, a folder entry of
// kind `link` on the wire, never an entity.
export { LINK_MODEL, linkItems, backfillLinkUuids, writeLinkRecords, linkRecordRefusal } from './link-records.js'

// File records — `@uniweb/file`: the file itself in `records/uniweb/file/` on the file side, a folder
// entry of kind `file` on the wire, its value an asset.
export { FILE_MODEL, fileItems, bankedFileUuids, filesToPull } from './file-records.js'
