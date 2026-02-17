import express, { Request, Response, NextFunction } from 'express';
import cors from 'cors';
import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import multer from 'multer';
import axios from 'axios';
import { Pool } from 'pg';
import dotenv from 'dotenv';
import path from 'path';

dotenv.config();

const app = express();
const pool = new Pool({ connectionString: process.env.DATABASE_URL });

// Multer configuration for file uploads
const storage = multer.diskStorage({
    destination: (req, file, cb) => {
        cb(null, 'uploads/');
    },
    filename: (req, file, cb) => {
        const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
        cb(null, uniqueSuffix + '-' + file.originalname);
    }
});
const upload = multer({ storage: storage });

// Middleware
app.use(cors());
app.use(express.json());

// Custom Request type with userId
interface AuthRequest extends Request {
    userId?: number;
}

// Auth Middleware
const authMiddleware = async (req: AuthRequest, res: Response, next: NextFunction) => {
    const authHeader = req.headers.authorization;
    
    if (!authHeader) {
        return res.status(401).json({ error: 'No token provided' });
    }
    
    const token = authHeader.split(' ')[1];
    
    if (!token) {
        return res.status(401).json({ error: 'Invalid token format' });
    }
    
    try {
        const decoded = jwt.verify(token, process.env.JWT_SECRET!) as { userId: number };
        req.userId = decoded.userId;
        next();
    } catch (error) {
        res.status(401).json({ error: 'Invalid or expired token' });
    }
};

// ============ HEALTH CHECK ============
app.get('/', (req: Request, res: Response) => {
    res.json({ 
        status: 'Backend running!',
        timestamp: new Date().toISOString()
    });
});

// ============ AUTH ENDPOINTS ============

// Signup
app.post('/auth/signup', async (req: Request, res: Response) => {
    const { email, password } = req.body;
    
    if (!email || !password) {
        return res.status(400).json({ error: 'Email and password required' });
    }
    
    try {
        // Hash password
        const passwordHash = await bcrypt.hash(password, 10);
        
        // Insert user
        const result = await pool.query(
            'INSERT INTO users (email, password_hash) VALUES ($1, $2) RETURNING id, email',
            [email, passwordHash]
        );
        
        const user = result.rows[0];
        
        // Generate JWT token
        const token = jwt.sign({ userId: user.id }, process.env.JWT_SECRET!, { expiresIn: '7d' });
        
        res.json({ 
            token,
            user: {
                id: user.id,
                email: user.email
            }
        });
    } catch (error: any) {
        if (error.code === '23505') { // Unique violation
            res.status(400).json({ error: 'Email already exists' });
        } else {
            console.error('Signup error:', error);
            res.status(500).json({ error: 'Server error' });
        }
    }
});

// Login
app.post('/auth/login', async (req: Request, res: Response) => {
    const { email, password } = req.body;
    
    if (!email || !password) {
        return res.status(400).json({ error: 'Email and password required' });
    }
    
    try {
        const result = await pool.query(
            'SELECT id, email, password_hash FROM users WHERE email = $1',
            [email]
        );
        
        if (result.rows.length === 0) {
            return res.status(401).json({ error: 'Invalid credentials' });
        }
        
        const user = result.rows[0];
        
        // Verify password
        const valid = await bcrypt.compare(password, user.password_hash);
        
        if (!valid) {
            return res.status(401).json({ error: 'Invalid credentials' });
        }
        
        // Generate JWT token
        const token = jwt.sign({ userId: user.id }, process.env.JWT_SECRET!, { expiresIn: '7d' });
        
        res.json({ 
            token,
            user: {
                id: user.id,
                email: user.email
            }
        });
    } catch (error) {
        console.error('Login error:', error);
        res.status(500).json({ error: 'Server error' });
    }
});

// ============ DOCUMENT ENDPOINTS ============

// Upload document
app.post('/documents/upload', authMiddleware, upload.single('file'), async (req: AuthRequest, res: Response) => {
    if (!req.file) {
        return res.status(400).json({ error: 'No file uploaded' });
    }
    
    const { originalname, path: filePath } = req.file;
    const userId = req.userId!;
    
    try {
        console.log(`Uploading document: ${originalname} for user ${userId}`);
        
        // Save document to database
       const absolutePath = path.resolve(filePath);
const result = await pool.query(
    'INSERT INTO documents (user_id, filename, file_path) VALUES ($1, $2, $3) RETURNING id',
    [userId, originalname, absolutePath]  // ← Use absolute path
);
        
        const documentId = result.rows[0].id;
        
        console.log(`Document saved with ID: ${documentId}, calling AI service to index...`);
        
       
        // Call Python AI service to index the document
try {
    const absolutePath = path.resolve(filePath);
const provider = req.body.provider || 'groq';  // Get provider from request
const aiResponse = await axios.post(
    `${process.env.AI_SERVICE_URL}/ai/index-document`,
    {
        document_id: documentId,
        file_path: absolutePath,
        provider: provider  // ← Pass provider
    },
                { timeout: 120000 } // 2 minute timeout for large documents
            );
            
            console.log(`AI indexing successful:`, aiResponse.data);
            
            res.json({ 
                success: true, 
                document_id: documentId,
                filename: originalname,
                chunks_created: (aiResponse.data as any).chunks_created
            });
        } catch (aiError: any) {
            console.error('AI indexing error:', aiError.response?.data || aiError.message);
            
            // Delete the document record if indexing failed
            await pool.query('DELETE FROM documents WHERE id = $1', [documentId]);
            
            res.status(500).json({ 
                error: 'Failed to index document', 
                details: aiError.response?.data?.detail || aiError.message 
            });
        }
    } catch (error) {
        console.error('Document upload error:', error);
        res.status(500).json({ error: 'Failed to upload document' });
    }
});

// Get user's documents
app.get('/documents', authMiddleware, async (req: AuthRequest, res: Response) => {
    const userId = req.userId!;
    
    try {
        const result = await pool.query(
            'SELECT id, filename, subject, year, uploaded_at FROM documents WHERE user_id = $1 ORDER BY uploaded_at DESC',
            [userId]
        );
        
        res.json(result.rows);
    } catch (error) {
        console.error('Get documents error:', error);
        res.status(500).json({ error: 'Failed to fetch documents' });
    }
});

// Delete document
app.delete('/documents/:id', authMiddleware, async (req: AuthRequest, res: Response) => {
    const userId = req.userId!;
    const documentId = parseInt(req.params.id as string);
    
    try {
        const result = await pool.query(
            'DELETE FROM documents WHERE id = $1 AND user_id = $2 RETURNING id',
            [documentId, userId]
        );
        
        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'Document not found' });
        }
        
        res.json({ success: true });
    } catch (error) {
        console.error('Delete document error:', error);
        res.status(500).json({ error: 'Failed to delete document' });
    }
});

// ============ CONVERSATION ENDPOINTS ============

// Create conversation
app.post('/conversations', authMiddleware, async (req: AuthRequest, res: Response) => {
    const userId = req.userId!;
    const { title } = req.body;
    
    try {
        const result = await pool.query(
            'INSERT INTO conversations (user_id, title) VALUES ($1, $2) RETURNING id, title, created_at',
            [userId, title || 'New Conversation']
        );
        
        res.json(result.rows[0]);
    } catch (error) {
        console.error('Create conversation error:', error);
        res.status(500).json({ error: 'Failed to create conversation' });
    }
});

// Get user's conversations
app.get('/conversations', authMiddleware, async (req: AuthRequest, res: Response) => {
    const userId = req.userId!;
    
    try {
        const result = await pool.query(
            'SELECT id, title, created_at FROM conversations WHERE user_id = $1 ORDER BY created_at DESC',
            [userId]
        );
        
        res.json(result.rows);
    } catch (error) {
        console.error('Get conversations error:', error);
        res.status(500).json({ error: 'Failed to fetch conversations' });
    }
});

// Get messages in a conversation
app.get('/conversations/:id/messages', authMiddleware, async (req: AuthRequest, res: Response) => {
    const userId = req.userId!;
    const conversationId = parseInt(req.params.id as string);
    
    try {
        // Verify conversation belongs to user
        const convResult = await pool.query(
            'SELECT id FROM conversations WHERE id = $1 AND user_id = $2',
            [conversationId, userId]
        );
        
        if (convResult.rows.length === 0) {
            return res.status(404).json({ error: 'Conversation not found' });
        }
        
        // Get messages
        const result = await pool.query(
            'SELECT id, role, content, sources, created_at FROM messages WHERE conversation_id = $1 ORDER BY created_at ASC',
            [conversationId]
        );
        
        res.json(result.rows);
    } catch (error) {
        console.error('Get messages error:', error);
        res.status(500).json({ error: 'Failed to fetch messages' });
    }
});

// ============ CHAT ENDPOINT ============

// Send message and get AI response
app.post('/chat/send', authMiddleware, async (req: AuthRequest, res: Response) => {
    const userId = req.userId!;
    const { conversation_id, question, document_ids } = req.body;
    
    if (!conversation_id || !question) {
        return res.status(400).json({ error: 'conversation_id and question required' });
    }
    
    try {
        console.log(`User ${userId} asking: ${question}`);
        
        // Verify conversation belongs to user
        const convResult = await pool.query(
            'SELECT id FROM conversations WHERE id = $1 AND user_id = $2',
            [conversation_id, userId]
        );
        
        if (convResult.rows.length === 0) {
            return res.status(404).json({ error: 'Conversation not found' });
        }
        
        // Save user message
        await pool.query(
            'INSERT INTO messages (conversation_id, role, content) VALUES ($1, $2, $3)',
            [conversation_id, 'user', question]
        );
        
        // Call Python AI service for RAG answer
        const provider = req.body.provider || 'groq';
const aiResponse = await axios.post(
    `${process.env.AI_SERVICE_URL}/ai/rag-answer`,
    {
        user_id: userId,
        question: question,
        document_ids: document_ids || null,
        provider: provider
    },
            { timeout: 60000 } // 1 minute timeout
        );
        
        const { answer, sources } = aiResponse.data as any;
        
        console.log(`AI response received, ${sources?.length || 0} sources used`);
        
        // Save AI message
        const messageResult = await pool.query(
            'INSERT INTO messages (conversation_id, role, content, sources) VALUES ($1, $2, $3, $4) RETURNING id, role, content, sources, created_at',
            [conversation_id, 'assistant', answer, JSON.stringify(sources)]
        );
        
        res.json({
            message: messageResult.rows[0],
            answer: answer,
            sources: sources
        });
    } catch (error: any) {
        console.error('Chat error:', error.response?.data || error.message);
        res.status(500).json({ 
            error: 'Failed to process message',
            details: error.response?.data?.detail || error.message
        });
    }
});

// ============ START SERVER ============

const PORT = process.env.PORT || 3000;

app.listen(PORT, () => {
    console.log(`✅ Backend server running on http://localhost:${PORT}`);
    console.log(`✅ AI Service URL: ${process.env.AI_SERVICE_URL}`);
});