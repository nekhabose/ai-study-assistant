-- Enable extensions
CREATE EXTENSION IF NOT EXISTS vector;

-- Users table
CREATE TABLE users (
    id SERIAL PRIMARY KEY,
    email VARCHAR(255) UNIQUE NOT NULL,
    password_hash VARCHAR(255) NOT NULL,
    role VARCHAR(50) DEFAULT 'student',
    created_at TIMESTAMP DEFAULT NOW()
);

-- Documents table
CREATE TABLE documents (
    id SERIAL PRIMARY KEY,
    user_id INT REFERENCES users(id),
    filename VARCHAR(255) NOT NULL,
    file_path TEXT,
    file_type VARCHAR(50) DEFAULT 'pdf',
    subject VARCHAR(100),
    year INT,
    uploaded_at TIMESTAMP DEFAULT NOW()
);

-- Videos table
CREATE TABLE videos (
    id SERIAL PRIMARY KEY,
    user_id INT REFERENCES users(id),
    title VARCHAR(255),
    youtube_url TEXT,
    subject VARCHAR(100),
    year INT,
    created_at TIMESTAMP DEFAULT NOW()
);

-- Chunks table
CREATE TABLE chunks (
    id SERIAL PRIMARY KEY,
    document_id INT REFERENCES documents(id) ON DELETE CASCADE,
    video_id INT REFERENCES videos(id) ON DELETE CASCADE,
    content TEXT NOT NULL,
    embedding vector(1536),
    chunk_index INT,
    metadata JSONB,
    created_at TIMESTAMP DEFAULT NOW(),
    CHECK (
        (document_id IS NOT NULL AND video_id IS NULL) OR 
        (document_id IS NULL AND video_id IS NOT NULL)
    )
);

CREATE INDEX chunks_embedding_idx ON chunks 
USING ivfflat (embedding vector_cosine_ops)
WITH (lists = 100);

-- Conversations table
CREATE TABLE conversations (
    id SERIAL PRIMARY KEY,
    user_id INT REFERENCES users(id),
    title VARCHAR(255),
    created_at TIMESTAMP DEFAULT NOW()
);

-- Messages table
CREATE TABLE messages (
    id SERIAL PRIMARY KEY,
    conversation_id INT REFERENCES conversations(id) ON DELETE CASCADE,
    role VARCHAR(20) NOT NULL,
    content TEXT NOT NULL,
    sources JSONB,
    created_at TIMESTAMP DEFAULT NOW()
);

-- Assessments table
CREATE TABLE assessments (
    id SERIAL PRIMARY KEY,
    user_id INT REFERENCES users(id),
    title VARCHAR(255),
    assessment_type VARCHAR(50),
    difficulty VARCHAR(50),
    created_at TIMESTAMP DEFAULT NOW()
);

-- Questions table
CREATE TABLE questions (
    id SERIAL PRIMARY KEY,
    assessment_id INT REFERENCES assessments(id) ON DELETE CASCADE,
    question_text TEXT NOT NULL,
    question_type VARCHAR(50),
    correct_answer TEXT,
    options JSONB,
    points INT DEFAULT 1
);

-- Student responses table
CREATE TABLE responses (
    id SERIAL PRIMARY KEY,
    question_id INT REFERENCES questions(id),
    user_id INT REFERENCES users(id),
    answer_text TEXT,
    ai_score DECIMAL(5,2),
    ai_feedback TEXT,
    submitted_at TIMESTAMP DEFAULT NOW()
);

-- Performance indexes
CREATE INDEX idx_documents_user ON documents(user_id);
CREATE INDEX idx_videos_user ON videos(user_id);
CREATE INDEX idx_chunks_document ON chunks(document_id);
CREATE INDEX idx_chunks_video ON chunks(video_id);
CREATE INDEX idx_messages_conversation ON messages(conversation_id);
