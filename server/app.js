const express = require('express');
const cors = require('cors');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const sttLogic = require('./sttlogic'); // Import STT logic module

const app = express();

// Middleware
app.use(cors({
  origin: function (origin, callback) {
    // Allow requests with no origin (like mobile apps, Postman, etc.)
    if (!origin) return callback(null, true);
    
    // List of allowed origins
    const allowedOrigins = [
      'http://localhost:5173',
      'http://localhost:4028',
      // Add your frontend deployment URL here when you deploy it
      // 'https://your-frontend-domain.vercel.app'
    ];
    
    // Allow any Railway domain or localhost
    if (origin.includes('railway.app') || origin.includes('localhost')) {
      return callback(null, true);
    }
    
    if (allowedOrigins.includes(origin)) {
      return callback(null, true);
    }
    
    // For development, allow all origins
    if (process.env.NODE_ENV !== 'production') {
      return callback(null, true);
    }
    
    return callback(new Error('Not allowed by CORS'));
  },
  methods: ['GET', 'POST'],
  allowedHeaders: ['Content-Type'],
  credentials: true
}));

app.use(express.json());

// ✅ URL-encoded body parser (for Twilio webhooks)
app.use(express.urlencoded({ extended: false }));

app.use('/tts-audio', express.static(path.join(__dirname, 'public/tts-audio')));

console.log("📂 Serving static files from:", path.join(__dirname, 'public/tts-audio'));



// Directory Setup
const uploadsDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadsDir)) {
  fs.mkdirSync(uploadsDir);
}
app.use('/uploads', express.static(uploadsDir));

// Multer setup
const storage = multer.diskStorage({
  destination: function (req, file, cb) {
    cb(null, uploadsDir);
  },
  filename: function (req, file, cb) {
    const originalName = path.parse(file.originalname).name;
    const ext = path.extname(file.originalname);
    const timestamp = Date.now();
    cb(null, `${originalName}-${timestamp}${ext}`);
  }
});
const upload = multer({ storage });

// Routes
app.get('/', (req, res) => {
  res.json({ 
    message: 'Tele-core API is running...', 
    status: 'active',
    timestamp: new Date().toISOString()
  });
});

app.post('/api/audio', upload.single('audio'), sttLogic.handleAudioUpload);
app.get('/api/transcriptions', sttLogic.getTranscriptions);

// Export the app
module.exports = app;