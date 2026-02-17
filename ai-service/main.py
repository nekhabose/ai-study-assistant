from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel
import psycopg2
from psycopg2.extras import execute_values, RealDictCursor
import PyPDF2
import os
from typing import List, Optional
from dotenv import load_dotenv

load_dotenv()

app = FastAPI()

# Allow requests from React frontend
app.add_middleware(
    CORSMiddleware,
    allow_origins=["http://localhost:3001"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# Configuration
OPENAI_API_KEY = os.getenv("OPENAI_API_KEY")
GROQ_API_KEY = os.getenv("GROQ_API_KEY")
DATABASE_URL = os.getenv("DATABASE_URL")

# Initialize clients (only if keys are provided)
openai_client = None
groq_client = None

if OPENAI_API_KEY and OPENAI_API_KEY != "your-key-here":
    try:
        from openai import OpenAI
        openai_client = OpenAI(api_key=OPENAI_API_KEY)
        print("✅ OpenAI client initialized")
    except Exception as e:
        print(f"⚠️  OpenAI client failed: {e}")

if GROQ_API_KEY and GROQ_API_KEY != "your-key-here":
    try:
        from groq import Groq
        groq_client = Groq(api_key=GROQ_API_KEY)
        print("✅ Groq client initialized")
    except Exception as e:
        print(f"⚠️  Groq client failed: {e}")

# Database helper
def get_db_connection():
    return psycopg2.connect(DATABASE_URL)

# ============ REQUEST MODELS ============
class IndexDocumentRequest(BaseModel):
    document_id: int
    file_path: str
    provider: str = "groq"  # "openai" or "groq"

class RAGAnswerRequest(BaseModel):
    user_id: int
    question: str
    document_ids: Optional[List[int]] = None
    provider: str = "groq"  # "openai" or "groq"

# ============ HELPER FUNCTIONS ============

def extract_text_from_pdf(file_path: str) -> str:
    """Extract text from PDF file"""
    try:
        with open(file_path, 'rb') as file:
            reader = PyPDF2.PdfReader(file)
            text = ""
            for page in reader.pages:
                text += page.extract_text() + "\n"
        return text
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Error extracting PDF: {str(e)}")

def chunk_text(text: str, chunk_size: int = 500, overlap: int = 50) -> List[str]:
    """
    Split text into overlapping chunks
    """
    words = text.split()
    chunks = []
    
    for i in range(0, len(words), chunk_size - overlap):
        chunk = ' '.join(words[i:i + chunk_size])
        if len(chunk.split()) > 50:
            chunks.append(chunk)
    
    return chunks

def simple_text_embedding(text: str) -> List[float]:
    """
    Simple embedding using character frequencies (for Groq)
    Creates a 1536-dimensional vector
    """
    embedding = [0.0] * 1536
    
    # Use character frequencies and positions
    text_lower = text.lower()
    for i, char in enumerate(text_lower[:1536]):
        embedding[i] = ord(char) / 128.0
    
    # Add word-level features
    words = text_lower.split()[:100]
    for i, word in enumerate(words):
        if i < 100:
            embedding[1436 + i] = len(word) / 20.0
    
    # Normalize
    magnitude = sum(x*x for x in embedding) ** 0.5
    if magnitude > 0:
        embedding = [x / magnitude for x in embedding]
    
    return embedding

def get_embedding(text: str, provider: str = "groq") -> List[float]:
    """
    Get embedding using specified provider
    """
    try:
        if provider == "openai":
            if not openai_client:
                raise HTTPException(status_code=400, detail="OpenAI API key not configured")
            
            response = openai_client.embeddings.create(
                model="text-embedding-ada-002",
                input=text
            )
            return response.data[0].embedding
        
        elif provider == "groq":
            # Use simple text-based embedding for Groq
            return simple_text_embedding(text)
        
        else:
            raise HTTPException(status_code=400, detail=f"Unknown provider: {provider}")
    
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Error getting embedding: {str(e)}")

# ============ ENDPOINTS ============

@app.get("/")
def root():
    return {
        "status": "AI Service Running",
        "version": "1.0",
        "providers": {
            "openai": openai_client is not None,
            "groq": groq_client is not None
        }
    }

@app.post("/ai/index-document")
async def index_document(request: IndexDocumentRequest):
    """
    Index a document with specified provider
    """
    try:
        print(f"Indexing document {request.document_id} using {request.provider}")
        
        # Extract text
        text = extract_text_from_pdf(request.file_path)
        print(f"Extracted {len(text)} characters")
        
        # Chunk text
        chunks = chunk_text(text)
        print(f"Created {len(chunks)} chunks")
        
        # Connect to database
        conn = get_db_connection()
        cur = conn.cursor()
        
        # Store chunks with embeddings
        chunk_data = []
        for idx, chunk in enumerate(chunks):
            print(f"Processing chunk {idx + 1}/{len(chunks)} with {request.provider}")
            embedding = get_embedding(chunk, request.provider)
            
            chunk_data.append((
                request.document_id,
                None,
                chunk,
                embedding,
                idx,
                None
            ))
        
        # Batch insert
        execute_values(cur, """
            INSERT INTO chunks (document_id, video_id, content, embedding, chunk_index, metadata)
            VALUES %s
        """, chunk_data)
        
        conn.commit()
        cur.close()
        conn.close()
        
        print(f"Successfully indexed document {request.document_id}")
        
        return {
            "status": "success",
            "chunks_created": len(chunks),
            "total_words": len(text.split()),
            "provider": request.provider
        }
    
    except Exception as e:
        print(f"Error indexing document: {str(e)}")
        raise HTTPException(status_code=500, detail=str(e))

@app.post("/ai/rag-answer")
async def rag_answer(request: RAGAnswerRequest):
    """
    Answer questions using specified provider
    """
    try:
        print(f"Answering question using {request.provider}: {request.question}")
        
        # Get question embedding
        question_embedding = get_embedding(request.question, request.provider)
        
        # Connect to database
        conn = get_db_connection()
        cur = conn.cursor(cursor_factory=RealDictCursor)
        
        # Build query
        query = """
            SELECT c.content, c.document_id, d.filename
            FROM chunks c
            LEFT JOIN documents d ON c.document_id = d.id
            WHERE d.user_id = %s
        """
        params = [request.user_id]
        
        if request.document_ids:
            query += " AND c.document_id = ANY(%s)"
            params.append(request.document_ids)
        
        query += """
            ORDER BY c.embedding <=> %s::vector
            LIMIT 5
        """
        params.append(question_embedding)
        
        cur.execute(query, params)
        relevant_chunks = cur.fetchall()
        
        print(f"Found {len(relevant_chunks)} relevant chunks")
        
        if not relevant_chunks:
            return {
                "answer": "I don't have enough information to answer this question. Please upload relevant study materials first.",
                "sources": []
            }
        
        # Build context
        context_parts = []
        for i, chunk in enumerate(relevant_chunks):
            source = chunk['filename'] if chunk['filename'] else f"Document {chunk['document_id']}"
            context_parts.append(f"[Source {i+1}: {source}]\n{chunk['content']}")
        
        context = "\n\n---\n\n".join(context_parts)
        
        # Create prompt
        system_prompt = """You are an intelligent study assistant helping students understand their course materials.

Guidelines:
- Answer based ONLY on the provided context
- If the context doesn't contain the answer, say so clearly
- Cite sources using [Source N] references
- Explain concepts clearly and concisely
- Use examples when helpful"""

        user_prompt = f"""Context from study materials:

{context}

Student's Question: {request.question}

Please provide a clear, helpful answer based on the context above. Cite your sources."""
        
        # Call LLM based on provider
        print(f"Calling {request.provider} to generate answer...")
        
        if request.provider == "openai":
            if not openai_client:
                raise HTTPException(status_code=400, detail="OpenAI API key not configured")
            
            response = openai_client.chat.completions.create(
                model="gpt-3.5-turbo",
                messages=[
                    {"role": "system", "content": system_prompt},
                    {"role": "user", "content": user_prompt}
                ],
                temperature=0.7,
                max_tokens=500
            )
            answer = response.choices[0].message.content
        
        elif request.provider == "groq":
            if not groq_client:
                raise HTTPException(status_code=400, detail="Groq API key not configured")
            
            response = groq_client.chat.completions.create(
                model="llama-3.3-70b-versatile",
                messages=[
                    {"role": "system", "content": system_prompt},
                    {"role": "user", "content": user_prompt}
                ],
                temperature=0.7,
                max_tokens=500
            )
            answer = response.choices[0].message.content
        
        else:
            raise HTTPException(status_code=400, detail=f"Unknown provider: {request.provider}")
        
        # Prepare sources
        sources = [
            {
                "document_id": chunk['document_id'],
                "filename": chunk['filename']
            }
            for chunk in relevant_chunks
        ]
        
        cur.close()
        conn.close()
        
        print("Answer generated successfully")
        
        return {
            "answer": answer,
            "sources": sources,
            "chunks_used": len(relevant_chunks),
            "provider": request.provider
        }
    
    except Exception as e:
        print(f"Error generating answer: {str(e)}")
        raise HTTPException(status_code=500, detail=str(e))

if __name__ == "__main__":
    import uvicorn
    uvicorn.run(app, host="0.0.0.0", port=8000)