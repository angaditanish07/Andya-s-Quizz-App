// index.js
const express = require('express');
const http = require('http');
const socketIo = require('socket.io');
const mongoose = require('mongoose');
const cors = require('cors');
const path = require('path');
require('dotenv').config();

const authRoutes = require('./routes/auth');
const quizRoutes = require('./routes/quiz');
const { generateQuizCode } = require('./utils/quizCode');

const app = express();
const server = http.createServer(app);
const io = socketIo(server, {
  cors: {
    origin: process.env.NODE_ENV === 'production' ? false : "http://localhost:3000",
    methods: ["GET", "POST"]
  }
});

// Middleware
app.use(cors());
app.use(express.json());

// Routes
app.use('/api/auth', authRoutes);
app.use('/api/quiz', quizRoutes);

// Serve static files from React app in production
if (process.env.NODE_ENV === 'production') {
  app.use(express.static(path.join(__dirname, '../client/build')));
  
  app.get('*', (req, res) => {
    res.sendFile(path.join(__dirname, '../client/build', 'index.html'));
  });
}

// Socket.IO connection handling
const activeQuizzes = new Map();
const playerSessions = new Map();

io.on('connection', (socket) => {
  console.log('User connected:', socket.id);

  // Admin joins quiz control channel to claim admin socket for a quiz code
  socket.on('admin-join-quiz', async ({ quizCode }) => {
    try {
      const code = (quizCode || '').toUpperCase();

      if (!activeQuizzes.has(code)) {
        const Quiz = require('./models/Quiz');
        const quizDoc = await Quiz.findOne({ quizCode: code });
        if (!quizDoc) {
          socket.emit('quiz-error', { message: 'Quiz not found' });
          return;
        }
        global.createQuiz(quizDoc.toObject(), socket.id, code);
      } else {
        // Update admin socket id for this session
        const quiz = activeQuizzes.get(code);
        quiz.adminId = socket.id;
      }

      socket.join(code);
      socket.emit('admin-joined', { quizCode: code });
    } catch (e) {
      console.error('admin-join-quiz error:', e);
      socket.emit('quiz-error', { message: 'Could not join as admin' });
    }
  });

  // Player joins quiz
  socket.on('join-quiz', async ({ quizCode, playerName }) => {
    const code = quizCode.toUpperCase();
    console.log('Player trying to join quiz:', { quizCode: code, playerName });
    
    if (!activeQuizzes.has(code)) {
      console.log('Quiz not in active quizzes, checking database...');
      try {
        const Quiz = require('./models/Quiz');
        const quiz = await Quiz.findOne({ quizCode: code }); // ✅ FIXED

        if (!quiz) {
          console.log('Quiz not found in database');
          socket.emit('quiz-error', { message: 'Quiz not found' }); // ✅ FIXED
          return;
        }
        
        console.log('Quiz found in database, creating active session');
        global.createQuiz(quiz.toObject(), quiz.adminId, code);
      } catch (dbError) {
        console.error('Database error:', dbError);
        socket.emit('quiz-error', { message: 'Quiz not found' }); // ✅ FIXED
        return;
      }
    }

    const quiz = activeQuizzes.get(code);
    console.log('Active quiz found:', quiz ? 'Yes' : 'No');
    
    if (quiz.players.length >= 30) {
      socket.emit('quiz-error', { message: 'Quiz is full (max 30 players)' }); // ✅ FIXED
      return;
    }

    // Add player to quiz
    if (!quiz.players.some(p => p.name === playerName)) {
      quiz.players.push({
        name: playerName,
        id: socket.id,         // Use id for consistency
        score: 0,              // Always start with score 0
        answers: [],           // Track answers for leaderboard
        currentQuestionIndex: 0
      });
    }

    playerSessions.set(socket.id, { quizCode: code, playerName });

    socket.join(code);
    console.log('Player added to quiz, emitting joined-quiz event');
    socket.emit('joined-quiz', { quiz: quiz.quizData, playerId: socket.id });
    
    // Notify all players
    io.to(code).emit('player-joined', {
      playerName,
      totalPlayers: quiz.players.length
    });

    // Send leaderboard
    const leaderboard = [...quiz.players] // ✅ FIXED
      .sort((a, b) => b.score - a.score)
      .map(p => ({ name: p.name, score: p.score }));
    
    io.to(code).emit('leaderboard-update', leaderboard);

    // Emit full player list to all clients in the room
    io.to(code).emit('player-list', quiz.players);

  });

  // Admin requests current player list
  socket.on('get-player-list', ({ quizCode }) => {
    const code = quizCode.toUpperCase();
    const quiz = activeQuizzes.get(code);
    if (quiz) {
      socket.emit('player-list', quiz.players);
    }
  });

  // Player submits answer (self-paced scoring and progression)
  socket.on('submit-answer', (data) => {
    try {
      const { answer, timeLeft } = data; // per-user remaining seconds
      const session = playerSessions.get(socket.id);
      
      if (!session) return;

      const quiz = activeQuizzes.get(session.quizCode);
      if (!quiz || !quiz.isActive) return;

      const player = quiz.players.find(p => p.id === socket.id);
      if (!player) return;

      const currentIndex = player.currentQuestionIndex || 0;
      const currentQuestion = quiz.quizData.questions[currentIndex];
      if (!currentQuestion) return;

      if (player.answers[currentIndex] !== undefined) return;

      const isCorrect = answer === currentQuestion.correctAnswer;
      const maxTime = currentQuestion.timer || 10;
      // Strict scoring: only correct answers get time-weighted decimal points.
      // points = question.points * (timeLeft / maxTime), rounded to 1 decimal
      const speedFactor = Math.max(0, Math.min(1, (timeLeft || 0) / maxTime));
      const rawPoints = isCorrect ? currentQuestion.points * speedFactor : 0;
      const points = Math.round(rawPoints * 10) / 10;

      player.answers[currentIndex] = { answer, isCorrect, points, timeLeft };
      player.score += points;

      socket.emit('answer-result', {
        isCorrect,
        points,
        correctAnswer: currentQuestion.correctAnswer
      });

      const leaderboard = [...quiz.players] // ✅ FIXED
        .sort((a, b) => b.score - a.score)
        .map(p => ({ name: p.name, score: Math.round(p.score * 10) / 10 }));
      
      io.to(session.quizCode).emit('leaderboard-update', leaderboard);

      // Advance only this player
      player.currentQuestionIndex = currentIndex + 1;
      if (player.currentQuestionIndex < quiz.quizData.questions.length) {
        sendQuestionToPlayer(socket, quiz);
      } else {
        // Player finished; emit ended just to this socket
        socket.emit('quiz-ended', {
          finalLeaderboard: leaderboard.map((p, index) => ({ position: index + 1, ...p })),
          totalQuestions: quiz.quizData.questions.length
        });
      }

    } catch (error) {
      console.error('Error submitting answer:', error);
    }
  });

  // Admin starts quiz (self-paced: send first question to each player)
  socket.on('start-quiz', (data) => {
    const { quizCode } = data;
    const quiz = activeQuizzes.get(quizCode);
    
    if (quiz && quiz.adminId === socket.id && !quiz.isActive) { // ✅ Admin check
      // Reset quiz state so it can be started again after ending
      quiz.isActive = true;
      quiz.currentQuestionIndex = 0;
      // Reset all players' progress and scores
      for (const p of quiz.players) {
        p.score = 0;
        p.answers = [];
        p.currentQuestionIndex = 0;
      }
      // Initialize per-player indices and send first question to each
      for (const player of quiz.players) {
        if (typeof player.currentQuestionIndex !== 'number') player.currentQuestionIndex = 0;
        const playerSocket = io.sockets.sockets.get(player.id);
        if (playerSocket) {
          sendQuestionToPlayer(playerSocket, quiz);
        }
      }

      // Push initial leaderboard to everyone (admin can listen too)
      const leaderboard = [...quiz.players]
        .sort((a, b) => b.score - a.score)
        .map(p => ({ name: p.name, score: p.score }));
      io.to(quizCode).emit('leaderboard-update', leaderboard);
    }
  });

  // Player requests current game state (useful after route changes)
  socket.on('get-current-state', ({ quizCode }) => {
    try {
      const code = (quizCode || '').toUpperCase();
      const quiz = activeQuizzes.get(code);
      if (!quiz) return;

      // Always send latest leaderboard
      const leaderboard = [...quiz.players]
        .sort((a, b) => b.score - a.score)
        .map(p => ({ name: p.name, score: p.score }));
      socket.emit('leaderboard-update', leaderboard);

      // If game already active, send the player's current question
      if (quiz.isActive) {
        sendQuestionToPlayer(socket, quiz);
      } else {
        // Not active: inform client it is waiting
        socket.emit('quiz-status', { status: 'waiting' });
      }
    } catch (e) {
      console.error('get-current-state error:', e);
    }
  });

  // Admin or clients can request current leaderboard anytime
  socket.on('get-leaderboard', ({ quizCode }) => {
    const code = (quizCode || '').toUpperCase();
    const quiz = activeQuizzes.get(code);
    if (!quiz) return;
    const leaderboard = [...quiz.players]
      .sort((a, b) => b.score - a.score)
      .map(p => ({ name: p.name, score: p.score }));
    socket.emit('leaderboard-update', leaderboard);
  });

  // Player leaves quiz voluntarily
  socket.on('leave-quiz', () => {
    try {
      const session = playerSessions.get(socket.id);
      if (!session) return;
      const code = session.quizCode;
      const quiz = activeQuizzes.get(code);
      if (!quiz) return;

      // Remove player
      quiz.players = quiz.players.filter(p => p.id !== socket.id);
      playerSessions.delete(socket.id);

      // Leave the room
      socket.leave(code);

      // Update others
      const leaderboard = [...quiz.players]
        .sort((a, b) => b.score - a.score)
        .map(p => ({ name: p.name, score: p.score }));
      io.to(code).emit('leaderboard-update', leaderboard);
      io.to(code).emit('player-list', quiz.players);
      io.to(code).emit('player-left', { totalPlayers: quiz.players.length });

      // Acknowledge to leaver
      socket.emit('left-quiz');
    } catch (e) {
      console.error('leave-quiz error:', e);
    }
  });
  // Admin next question
  socket.on('next-question', (data) => {
    const { quizCode } = data;
    const quiz = activeQuizzes.get(quizCode);
    
    if (quiz && quiz.adminId === socket.id && quiz.isActive) { // ✅ Admin check
      quiz.currentQuestionIndex++;
      
      if (quiz.currentQuestionIndex < quiz.quizData.questions.length) {
        startQuestion(quizCode);
      } else {
        endQuiz(quizCode);
      }
    }
  });

  // Admin end quiz
  socket.on('end-quiz', (data) => {
    const { quizCode } = data;
    const quiz = activeQuizzes.get(quizCode);

    if (quiz && quiz.adminId === socket.id) { // ✅ Admin check
      endQuiz(quizCode);
    }
  });

  // Disconnect handling
  socket.on('disconnect', () => {
    const session = playerSessions.get(socket.id);
    if (session) {
      const quiz = activeQuizzes.get(session.quizCode);
      if (quiz) {
        quiz.players = quiz.players.filter(p => p.id !== socket.id);
        
        const leaderboard = [...quiz.players] // ✅ FIXED
          .sort((a, b) => b.score - a.score)
          .map(p => ({ name: p.name, score: p.score }));
        
        io.to(session.quizCode).emit('leaderboard-update', leaderboard);
        // Also emit updated player list and a player-left event for waiting rooms
        io.to(session.quizCode).emit('player-list', quiz.players);
        io.to(session.quizCode).emit('player-left', { totalPlayers: quiz.players.length });
      }
      playerSessions.delete(socket.id);
    }
    console.log('User disconnected:', socket.id);
  });
});

// Helper functions
function startQuestion(quizCode) {
  const quiz = activeQuizzes.get(quizCode);
  if (!quiz) return;

  const question = quiz.quizData.questions[quiz.currentQuestionIndex];
  const questionData = {
    questionIndex: quiz.currentQuestionIndex,
    totalQuestions: quiz.quizData.questions.length,
    question: question.question,
    options: question.options,
    points: question.points,
    timer: question.timer || 10
  };

  io.to(quizCode).emit('question-start', questionData);

  quiz.timer = setTimeout(() => {
    io.to(quizCode).emit('question-end', {
      questionIndex: quiz.currentQuestionIndex,
      correctAnswer: question.correctAnswer
    });
  }, (question.timer || 10) * 1000);
}

// Send current question to a single player socket based on their own index
function sendQuestionToPlayer(targetSocket, quiz) {
  try {
    const player = quiz.players.find(p => p.id === targetSocket.id);
    if (!player) return;
    const idx = player.currentQuestionIndex || 0;
    const question = quiz.quizData.questions[idx];
    if (!question) return;
    const questionData = {
      questionIndex: idx,
      totalQuestions: quiz.quizData.questions.length,
      question: question.question,
      options: question.options,
      points: question.points,
      timer: question.timer || 10
    };
    targetSocket.emit('question-start', questionData);
  } catch (e) {
    console.error('sendQuestionToPlayer error:', e);
  }
}

function endQuiz(quizCode) {
  const quiz = activeQuizzes.get(quizCode);
  if (!quiz) return;

  quiz.isActive = false;
  if (quiz.timer) clearTimeout(quiz.timer);

  const finalLeaderboard = [...quiz.players] // ✅ FIXED
    .sort((a, b) => b.score - a.score)
    .map((p, index) => ({
      position: index + 1,
      name: p.name,
      score: p.score
    }));

  io.to(quizCode).emit('quiz-ended', {
    finalLeaderboard,
    totalQuestions: quiz.quizData.questions.length
  });

  // Persist results for later viewing
  try {
    const Result = require('./models/Result');
    const title = quiz.quizData?.title || '';
    Result.create({
      quizCode: quizCode,
      title,
      finalLeaderboard,
      totalQuestions: quiz.quizData.questions.length
    }).catch(err => console.error('Persist result error:', err));
  } catch (e) {
    console.error('Result model error:', e);
  }

  setTimeout(() => activeQuizzes.delete(quizCode), 5 * 60 * 1000);
}

// Create quiz (admin function)
function createQuiz(quizData, adminId, quizId) {
  const quiz = {
    quizData,
    adminId,
    players: [],
    isActive: false,
    currentQuestionIndex: 0,
    createdAt: new Date()
  };
  
  activeQuizzes.set(quizId, quiz);
  return quizId;
}
global.createQuiz = createQuiz;

// Database connection
mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/quiz-app')
  .then(() => console.log('Connected to MongoDB'))
  .catch(err => console.error('MongoDB connection error:', err));

const PORT = process.env.PORT || 5000;
server.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});
