import { z } from 'zod';
import { wellFormed } from './common.ts';
import { CreatePublishSessionRequest } from './publish.ts';

const Path = z.string().min(1).max(1024);

/** The query of a document read: a file path, the version's entry page when left out. */
export const VersionDocumentQuery = z.object({ path: Path.optional() });
export type VersionDocumentQuery = z.infer<typeof VersionDocumentQuery>;

/**
 * One Markdown file of a version, as text to edit. `content` is the file as stored, with its line
 * endings and a leading BOM; it comes from the artifact and is untrusted.
 */
export const VersionDocument = z.object({
  version_id: z.string(),
  version_number: z.number().int(),
  path: z.string(),
  content: z.string(),
});
export type VersionDocument = z.infer<typeof VersionDocument>;

/**
 * Saves one Markdown file as a new version on top of the one the editor saw. `path` defaults to
 * the entry page. A lone surrogate is refused, as it could not be stored as it was sent, and so is
 * a NUL, which would make the file binary: it could not be opened to edit again.
 */
export const SaveDocumentRequest = z.object({
  expected_version_id: z.string(),
  path: Path.optional(),
  content: wellFormed(z.string()).refine((text) => !text.includes('\0'), {
    message: 'Must not contain NUL characters',
  }),
  message: CreatePublishSessionRequest.shape.message,
});
export type SaveDocumentRequest = z.infer<typeof SaveDocumentRequest>;
