import { INSIGHT_PROMPT_VERSION } from '../../../src/shared/conversation-insights'

export const aiSchema = `
CREATE TABLE ai_models (
 id TEXT PRIMARY KEY,
 version INTEGER NOT NULL CHECK(version>0),
 data TEXT NOT NULL CHECK(json_valid(data)),
 encrypted_key TEXT
) STRICT;
CREATE TABLE ai_model_versions (
 model_id TEXT NOT NULL REFERENCES ai_models(id),
 version INTEGER NOT NULL,
 data TEXT NOT NULL CHECK(json_valid(data)),
 encrypted_key TEXT,
 change_source TEXT NOT NULL DEFAULT 'settings' CHECK(change_source IN ('settings','catalog','account')),
 PRIMARY KEY(model_id,version)
) STRICT;
CREATE TABLE ai_skills (
 id TEXT PRIMARY KEY,
 data TEXT NOT NULL CHECK(json_valid(data))
) STRICT;
CREATE TABLE ai_preparations (
 token TEXT PRIMARY KEY,
 conversation_id INTEGER NOT NULL REFERENCES conversations(id),
 data TEXT NOT NULL CHECK(json_valid(data)),
 self_fingerprint TEXT NOT NULL,
 model_version INTEGER NOT NULL,
 prompt_version TEXT NOT NULL DEFAULT '${INSIGHT_PROMPT_VERSION}',
 expires_at_ms INTEGER NOT NULL,
 insight_snapshot TEXT CHECK(insight_snapshot IS NULL OR json_valid(insight_snapshot))
) STRICT;
CREATE TABLE ai_analysis_tasks (
 id INTEGER PRIMARY KEY AUTOINCREMENT,
 conversation_id INTEGER NOT NULL REFERENCES conversations(id),
 request_id TEXT NOT NULL UNIQUE,
 preparation_token TEXT NOT NULL UNIQUE REFERENCES ai_preparations(token),
 model_id TEXT NOT NULL REFERENCES ai_models(id),
 model_version INTEGER NOT NULL,
 prompt_version TEXT NOT NULL DEFAULT '${INSIGHT_PROMPT_VERSION}',
 self_fingerprint TEXT NOT NULL,
 snapshot_max_id INTEGER NOT NULL,
 state TEXT NOT NULL CHECK(state IN ('queued','running','completed','stopped','failed','interrupted')),
 total_messages INTEGER NOT NULL CHECK(total_messages>=0),
 skipped_messages INTEGER NOT NULL CHECK(skipped_messages>=0),
 event_sequence INTEGER NOT NULL DEFAULT 0,
 error TEXT,
 checkpoint TEXT,
 created_at_ms INTEGER,
 completed_at_ms INTEGER,
 pinned INTEGER NOT NULL DEFAULT 0 CHECK(pinned IN (0,1)),
 list_rank INTEGER NOT NULL DEFAULT 0,
 thinking_level TEXT,
 prompt_snapshot TEXT CHECK(prompt_snapshot IS NULL OR json_valid(prompt_snapshot)),
 title TEXT,
 elapsed_ms INTEGER NOT NULL DEFAULT 0 CHECK(elapsed_ms>=0),
 processing_snapshot TEXT CHECK(processing_snapshot IS NULL OR json_valid(processing_snapshot)),
 failure_operation_id TEXT,
 failure_at_ms INTEGER CHECK(failure_at_ms >= 0),
 methodology_snapshot TEXT NOT NULL CHECK(json_valid(methodology_snapshot)),
 model_history TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(model_history) AND json_type(model_history)='array')
) STRICT;
CREATE INDEX analysis_list_order ON ai_analysis_tasks(conversation_id,pinned DESC,list_rank,id DESC);
CREATE UNIQUE INDEX ai_one_active_analysis ON ai_analysis_tasks(conversation_id) WHERE state IN ('queued','running');
CREATE TABLE ai_analysis_coverage (
 task_id INTEGER NOT NULL REFERENCES ai_analysis_tasks(id),
 message_id INTEGER NOT NULL REFERENCES messages(id),
 PRIMARY KEY(task_id,message_id)
) STRICT;
CREATE TABLE ai_reports (
 task_id INTEGER PRIMARY KEY REFERENCES ai_analysis_tasks(id),
 content_revision TEXT NOT NULL,
 summary TEXT NOT NULL CHECK(json_valid(summary)),
 data TEXT NOT NULL CHECK(json_valid(data))
) STRICT;
CREATE TABLE ai_threads (
 id INTEGER PRIMARY KEY AUTOINCREMENT,
 conversation_id INTEGER NOT NULL REFERENCES conversations(id),
 title TEXT NOT NULL DEFAULT '新对话',
 created_at_ms INTEGER NOT NULL DEFAULT 0 CHECK(created_at_ms>=0),
 updated_at_ms INTEGER NOT NULL DEFAULT 0 CHECK(updated_at_ms>=0),
 pinned INTEGER NOT NULL DEFAULT 0 CHECK(pinned IN (0,1)),
 list_rank INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE INDEX ai_threads_conversation_updated ON ai_threads(conversation_id,updated_at_ms DESC,id DESC);
CREATE INDEX threads_list_order ON ai_threads(conversation_id,pinned DESC,list_rank,updated_at_ms DESC,id DESC);
CREATE TABLE ai_turns (
 id INTEGER PRIMARY KEY AUTOINCREMENT,
 thread_id INTEGER NOT NULL REFERENCES ai_threads(id),
 request_id TEXT NOT NULL,
 prompt TEXT NOT NULL,
 reference_ids TEXT NOT NULL CHECK(json_valid(reference_ids)),
 model_id TEXT NOT NULL REFERENCES ai_models(id),
 model_version INTEGER NOT NULL,
 skill TEXT CHECK(skill IS NULL OR json_valid(skill)),
 self_fingerprint TEXT NOT NULL,
 text TEXT NOT NULL DEFAULT '',
 state TEXT NOT NULL CHECK(state IN ('queued','running','completed','stopped','failed','interrupted')),
 attempt INTEGER NOT NULL DEFAULT 1 CHECK(attempt>0),
 event_sequence INTEGER NOT NULL DEFAULT 0,
 error TEXT,
 checkpoint TEXT,
 thinking_level TEXT,
 system_prompt TEXT,
 methodology_snapshot TEXT NOT NULL CHECK(json_valid(methodology_snapshot)),
 UNIQUE(thread_id,request_id)
) STRICT;
CREATE UNIQUE INDEX ai_one_active_turn ON ai_turns(thread_id) WHERE state IN ('queued','running');
CREATE TABLE ai_request_usage (
 owner_kind TEXT NOT NULL CHECK(owner_kind IN ('analysis','turn')),
 owner_id INTEGER NOT NULL,
 request_id TEXT NOT NULL,
 data TEXT NOT NULL CHECK(json_valid(data)),
 model_id TEXT,
 model_version INTEGER,
 PRIMARY KEY(owner_kind,owner_id,request_id)
) STRICT;
CREATE TABLE ai_insight_snapshots (
 task_id INTEGER PRIMARY KEY REFERENCES ai_analysis_tasks(id) ON DELETE CASCADE,
 scope TEXT NOT NULL CHECK(json_valid(scope)),
 timezone TEXT NOT NULL,
 created_at_ms INTEGER NOT NULL,
 source_text_bytes INTEGER CHECK(source_text_bytes >= 0),
 source_start_time_ms INTEGER,
 source_end_time_ms INTEGER,
 sources TEXT NOT NULL CHECK(json_valid(sources) AND json_type(sources)='array')
) STRICT;
CREATE TABLE ai_insight_evidence_cards (
 task_id INTEGER NOT NULL REFERENCES ai_analysis_tasks(id) ON DELETE CASCADE,
 segment_index INTEGER NOT NULL CHECK(segment_index >= 0),
 start_message_id INTEGER NOT NULL,
 end_message_id INTEGER NOT NULL,
 start_time_ms INTEGER,
 end_time_ms INTEGER,
 data TEXT NOT NULL CHECK(json_valid(data)),
 created_at_ms INTEGER NOT NULL,
 PRIMARY KEY(task_id,segment_index)
) STRICT;
`
