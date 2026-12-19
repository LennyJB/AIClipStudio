import { ClaudeModel, type EditorialModel } from '@acs/editorial';
import { AnalysisService } from './analysis/service';
import { AssetService } from './assets/service';
import type { AppContext } from './context';
import { DerivativeService } from './derivatives/service';
import { LeaseRepository } from './derivatives/leases';
import { EditorMediaService } from './clips/editor-media';
import { MediaAccess } from './clips/media-access';
import { JobRunner } from './jobs/runner';
import { StorageService } from './storage/service';
import { TranscriptionService } from './transcriptions/service';
import { ReviewService } from './review/service';
import { ExportAudioService } from './clips/export-audio';
import { ClipProjectService } from './clips/service';
import { RenderService } from './clips/render-service';
import { ContentTypeService } from './content/service';
import { WindowsFilePicker, type FilePicker } from './recordings/file-picker';
import { SourceLocations } from './recordings/source-location';
import { RecordingRemovalService } from './recordings/removal';
import { TrackSpeechService } from './recordings/speech';
import { StyleService } from './style/service';
import { StyleVisionService } from './style/vision';
import { RawExportService } from './clips/raw-export';
import type { VisionModelManifest } from './vision/model';
import { VisionModelService } from './vision/service';

export interface Services {
  runner: JobRunner;
  derivatives: DerivativeService;
  storage: StorageService;
  transcriptions: TranscriptionService;
  analysis: AnalysisService;
  review: ReviewService;
  exportAudio: ExportAudioService;
  clips: ClipProjectService;
  renders: RenderService;
  /** Médias de travail de l'éditeur (étape 7d) : préparation, baux, accès protégé. */
  editorMedia: EditorMediaService;
  /** Bibliothèque de médias (étape 7f) : images fixes et effets sonores importés. */
  assets: AssetService;
  /** Types de contenu et segmentation temporelle (étape 9). */
  contentTypes: ContentTypeService;
  /** Fenêtre native de sélection de fichiers (import des enregistrements). */
  filePicker: FilePicker;
  /** Emplacement des originaux (disque local ou dossier synchronisé en ligne). */
  sourceLocations: SourceLocations;
  /** Retrait d'un enregistrement (données dérivées effacées, original et exports conservés). */
  removal: RecordingRemovalService;
  /** Mesure de parole d'une piste (aide pour déclarer des voix sur la piste « Jeu »). */
  speech: TrackSpeechService;
  /** Apprentissage du style de montage (étape 10). */
  style: StyleService;
  styleVision: StyleVisionService;
  /** Export brut (MP4 au format d'origine, vidéo copiée, son mixé). */
  rawExports: RawExportService;
  /** Reconnaissance d'image locale (modèle CLIP facultatif) pour les types de contenu. */
  vision: VisionModelService;
}

export interface ServiceOptions {
  /**
   * Modèle éditorial. Par défaut : Claude API si ANTHROPIC_API_KEY est configurée (créé à la
   * première utilisation), sinon aucun (seule la préparation locale est possible).
   * Les tests injectent un faux modèle : aucun appel réel.
   */
  model?: EditorialModel | null;
  /** Sélecteur de fichiers. Par défaut : fenêtre native de Windows. Les tests en injectent un faux. */
  filePicker?: FilePicker;
  /** Modèle de reconnaissance d'image. Par défaut : CLIP figé. Les tests servent de faux fichiers. */
  visionManifest?: VisionModelManifest;
}

/** Assemble les services partagés par l'API et les scripts CLI. */
export function createServices(ctx: AppContext, opts: ServiceOptions = {}): Services {
  let model: EditorialModel | null | undefined = opts.model;
  const modelProvider = () => {
    if (model === undefined) {
      const apiKey = ctx.config.claude.apiKey;
      model = apiKey ? new ClaudeModel({ apiKey }) : null;
    }
    return model;
  };
  const storage = new StorageService(ctx);
  // Les services créent des traitements : ils reçoivent le runner de façon différée.
  const derivatives = new DerivativeService(ctx, () => runner);
  const transcriptions = new TranscriptionService(ctx, () => runner, derivatives);
  const analysis = new AnalysisService(ctx, () => runner, derivatives, modelProvider);
  const vision = new VisionModelService(ctx, () => runner, opts.visionManifest);
  const contentTypes = new ContentTypeService(ctx, () => runner, analysis, derivatives, vision);
  const review = new ReviewService(ctx, transcriptions, derivatives);
  const exportAudio = new ExportAudioService(ctx);
  const clips = new ClipProjectService(ctx, review, analysis, exportAudio);
  const assets = new AssetService(ctx, () => runner);
  const speech = new TrackSpeechService(ctx, () => runner);
  const rawExports = new RawExportService(ctx, () => runner, clips.guard, exportAudio);
  clips.edits.assetGuard = (d) => assets.assertReferencable(d);
  const style = new StyleService(
    ctx,
    () => runner,
    analysis,
    () => clips.edits,
  );
  clips.styleProvider = style;
  const styleVision = new StyleVisionService(ctx, () => runner, style, modelProvider);
  style.visionObservation = (id) => styleVision.latestObservation(id);
  const renders = new RenderService(ctx, clips, exportAudio, () => runner, assets);
  const editorMedia = new EditorMediaService(
    ctx,
    clips,
    derivatives,
    exportAudio,
    new MediaAccess(ctx.config.editor),
    new LeaseRepository(ctx.db),
  );
  const runner: JobRunner = new JobRunner(
    ctx,
    {
      ...derivatives.handlers(),
      ...transcriptions.handlers(),
      ...analysis.handlers(),
      ...renders.handlers(),
      ...contentTypes.handlers(),
      ...style.handlers(),
      ...styleVision.handlers(),
      ...rawExports.handlers(),
      ...speech.handlers(),
      ...vision.handlers(),
      ...assets.handlers(),
    },
    {
      onSucceeded: async () => {
        await storage.enforceCacheBudget();
      },
    },
  );
  // Une décision de revue qui change annule les rendus en attente ou en cours du moment
  // (économie de calcul ; la garantie reste la publication sous verrou).
  review.onDecisionChanged = (proposalIds) => renders.cancelForProposals(proposalIds);
  return {
    runner,
    derivatives,
    storage,
    transcriptions,
    analysis,
    review,
    exportAudio,
    clips,
    renders,
    editorMedia,
    assets,
    contentTypes,
    filePicker: opts.filePicker ?? new WindowsFilePicker(),
    sourceLocations: new SourceLocations(),
    removal: new RecordingRemovalService(ctx),
    speech,
    style,
    styleVision,
    rawExports,
    vision,
  };
}

/** Au démarrage : traitements, transcriptions et analyses restés « en cours » deviennent interrompus. */
export function recoverServices(s: Services) {
  s.runner.recover();
  s.transcriptions.recover();
  s.analysis.recover();
  s.style.recover();
  // Les rendus « en publication » sont récupérés de façon asynchrone : `recoverFinalizing()`
  // doit être attendu avant tout autre travail (serveur et CLI).
  s.renders.recoverStale();
}
