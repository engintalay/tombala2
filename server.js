const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const fs = require('fs');
const open = require('open'); // Ensure this line is present

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

let drawnNumbers = [];
let cinkoAchieved = false;
let ciftCinkoAchieved = false;
let gameStarted = false;
let gameStarter = null;
const clientColors = {};
const colors = ['#FF5733', '#33FF57', '#3357FF', '#FF33A1', '#A133FF', '#33FFF5'];
const players = new Map();
const rateLimits = new Map(); // Rate limiting için

// Rate limiting fonksiyonu
function checkRateLimit(clientId, action, limit = 5, window = 1000) {
    const now = Date.now();
    const key = `${clientId}-${action}`;
    
    if (!rateLimits.has(key)) {
        rateLimits.set(key, { count: 1, resetTime: now + window });
        return true;
    }
    
    const rateData = rateLimits.get(key);
    if (now > rateData.resetTime) {
        rateData.count = 1;
        rateData.resetTime = now + window;
        return true;
    }
    
    if (rateData.count >= limit) {
        return false;
    }
    
    rateData.count++;
    return true;
}

app.use(express.static('public'));

wss.on('connection', (ws, req) => {
    const ip = req.socket.remoteAddress; // Get the client's IP address
    const clientId = ip + Date.now(); // Generate a unique client ID
    const clientColor = colors.pop() || '#000000'; // Assign a color or default to black
    clientColors[clientId] = clientColor;
    const isSpectator = gameStarted; // Oyun başlamışsa izleyici
    players.set(clientId, {
        id: clientId,
        ws,
        name: null, // Başlangıçta null, kullanıcı gireceğinde güncellenecek
        ready: false,
        color: clientColor,
        spectator: isSpectator
    });

    console.log(`New client connected: ${ip} (${isSpectator ? 'Spectator' : 'Player'})`);
    ws.send(JSON.stringify({
        type: 'init',
        clientId,
        drawnNumbers,
        cinkoAchieved,
        ciftCinkoAchieved,
        gameStarted,
        clientColor,
        spectator: isSpectator,
        players: getPublicPlayers()
    }));
    broadcastPlayers();

    ws.on('message', (message) => {
        console.log(`Received message from ${ip}:`, message);
        
        // Rate limiting kontrolü
        if (!checkRateLimit(clientId, 'message', 10, 1000)) {
            ws.send(JSON.stringify({ type: 'alert', message: 'Çok hızlı mesaj gönderiyorsunuz.' }));
            return;
        }
        
        try {
            const data = JSON.parse(message);
            if (data.type === 'drawNumber' && gameStarted && ws === gameStarter) {
                if (!checkRateLimit(clientId, 'drawNumber', 2, 1000)) {
                    ws.send(JSON.stringify({ type: 'alert', message: 'Çok hızlı taş çekiyorsunuz.' }));
                    return;
                }
                drawNumber(ws);
            } else if (data.type === 'startGame') {
                const everyoneReady = Array.from(players.values()).every((p) => p.ready);
                if (!everyoneReady) {
                    ws.send(JSON.stringify({ type: 'alert', message: 'Tüm oyuncular hazır olmalı.' }));
                    return;
                }
                gameStarted = true;
                gameStarter = ws;
                resetOtherClientsCards();
                saveSelectedCards(data.selectedCards);
                broadcast({ type: 'startGame', starterId: clientId });
                resetReadiness();
            } else if (data.type === 'resetGame' && ws === gameStarter) {
                resetGame();
                broadcast({ type: 'resetGame' });
            } else if (data.type === 'saveCard') {
                saveCard(data.cardId, data.cardNumbers, data.ownerName);
            } else if (data.type === 'removeCard') {
                removeCard(data.cardId);
                broadcast({ type: 'deselectCard', cardId: data.cardId });
            } else if (data.type === 'selectCard') {
                if (players.get(clientId)?.spectator) {
                    ws.send(JSON.stringify({ type: 'alert', message: 'İzleyiciler kart seçemez.' }));
                    return;
                }
                saveCard(data.cardId, data.cardNumbers, data.ownerName);
                broadcast({ type: 'selectCard', cardId: data.cardId, cardNumbers: data.cardNumbers, ownerName: data.ownerName, clientColor });
            } else if (data.type === 'deselectCard') {
                if (players.get(clientId)?.spectator) {
                    ws.send(JSON.stringify({ type: 'alert', message: 'İzleyiciler kart seçimini değiştiremez.' }));
                    return;
                }
                removeCard(data.cardId);
                broadcast({ type: 'deselectCard', cardId: data.cardId });
            } else if (data.type === 'stopGame') {
                gameStarted = false;
                broadcast({ type: 'stopGame' });
            } else if (data.type === 'setName') {
                const player = players.get(clientId);
                if (player && data.name && data.name.trim()) {
                    const oldName = player.name;
                    player.name = data.name.trim();
                    console.log(`Player ${clientId} set name to: ${player.name}`);
                    if (oldName !== player.name) {
                        broadcastPlayers();
                    }
                }
            } else if (data.type === 'setReady') {
                const player = players.get(clientId);
                if (player && !player.spectator) {
                    const oldReady = player.ready;
                    player.ready = Boolean(data.ready);
                    if (oldReady !== player.ready) {
                        broadcastPlayers();
                    }
                }
            }
        } catch (error) {
            console.error(`Error parsing message from ${ip}:`, error);
        }
    });

    ws.on('close', () => {
        console.log(`Client disconnected: ${ip}`);
        if (clientColors[clientId]) {
            colors.push(clientColors[clientId]);
            delete clientColors[clientId];
        }
        
        // Oyun başlatanı temizle
        if (gameStarter === ws) {
            gameStarter = null;
            gameStarted = false;
            broadcast({ type: 'alert', message: 'Oyun başlatan ayrıldı, oyun durduruldu.' });
        }
        
        players.delete(clientId);
        broadcastPlayers();
    });

    ws.on('error', (error) => {
        console.error(`WebSocket error from ${ip}:`, error);
    });
});

app.get('/generateCard', (req, res) => {
    const card = generateCard();
    res.json(card);
});

app.get('/cards.json', (req, res) => {
    fs.readFile('cards.json', 'utf8', (err, data) => {
        if (err) {
            res.status(500).send('Error reading cards.json');
            return;
        }
        res.json(JSON.parse(data));
    });
});

app.get('/savedCards', (req, res) => {
    fs.readFile('otherClientsCards.json', 'utf8', (err, data) => {
        if (err) {
            res.status(500).send('Error reading otherClientsCards.json');
            return;
        }
        res.json(JSON.parse(data));
    });
});

function generateCard() {
    const card = [];
    while (card.length < 15) {
        const number = Math.floor(Math.random() * 90) + 1;
        if (!card.includes(number)) {
            card.push(number);
        }
    }
    return card;
}

function drawNumber(ws) {
    if (drawnNumbers.length >= 90) {
        ws.send(JSON.stringify({ type: 'alert', message: 'Tüm taşlar çekildi!' }));
        return;
    }
    let number;
    do {
        number = Math.floor(Math.random() * 90) + 1;
    } while (drawnNumbers.includes(number));
    drawnNumbers.push(number);
    broadcast({ type: 'drawNumber', number, drawnNumbers });
    checkForCinkoOrTombala();
}

function checkForCinkoOrTombala() {
    let cardsData = {};
    try {
        if (fs.existsSync('otherClientsCards.json')) {
            const fileContent = fs.readFileSync('otherClientsCards.json', 'utf8');
            cardsData = fileContent ? JSON.parse(fileContent) : {};
        }
    } catch (error) {
        console.error('Error reading cards data:', error);
        return;
    }
    const starterIp = gameStarter && gameStarter._socket ? gameStarter._socket.remoteAddress : 'Unknown';
    
    Object.entries(cardsData).forEach(([cardId, cardData]) => {
        const cardNumbers = cardData.cardNumbers;
        const rows = [0, 9, 18];
        let cinkoCount = 0;
        
        rows.forEach(start => {
            const rowNumbers = cardNumbers.slice(start, start + 9);
            const validNumbers = rowNumbers.filter(num => num !== null);
            const markedCount = validNumbers.filter(num => drawnNumbers.includes(num)).length;
            
            // Bir satırda tüm geçerli sayılar işaretlenmişse çinko
            if (validNumbers.length > 0 && markedCount === validNumbers.length) {
                cinkoCount++;
            }
        });
        if (cinkoCount === 1 && !cinkoAchieved) {
            console.log(`[Cinko Achieved] IP: ${starterIp}, Card ID: ${cardId}, Owner: ${cardData.ownerName}`);
            broadcast({ type: 'cinko', cardId, ownerName: cardData.ownerName, ip: starterIp });
            broadcast({ type: 'alert', message: 'Çinko!' });
            cinkoAchieved = true;
        } else if (cinkoCount === 2 && !ciftCinkoAchieved) {
            console.log(`[Çift Cinko Achieved] IP: ${starterIp}, Card ID: ${cardId}, Owner: ${cardData.ownerName}`);
            broadcast({ type: 'ciftCinko', cardId, ownerName: cardData.ownerName, ip: starterIp });
            broadcast({ type: 'alert', message: 'Çift Çinko!' });
            ciftCinkoAchieved = true;
        } else if (cinkoCount === 3) {
            console.log(`[Tombala Achieved] IP: ${starterIp}, Card ID: ${cardId}, Owner: ${cardData.ownerName}`);
            broadcast({ type: 'tombala', cardId, ownerName: cardData.ownerName, ip: starterIp });
            broadcast({ type: 'alert', message: 'Tombala!' });
            gameStarted = false;
        }
    });
}

function resetGame() {
    drawnNumbers = [];
    cinkoAchieved = false;
    ciftCinkoAchieved = false;
    gameStarted = false;
    gameStarter = null;
    resetOtherClientsCards(); // Add this line to reset the cards
    resetReadiness();
}

function broadcast(data) {
    wss.clients.forEach((client) => {
        if (client.readyState === WebSocket.OPEN) {
            client.send(JSON.stringify(data));
        }
    });
}

function getPublicPlayers() {
    return Array.from(players.values()).map((p) => ({
        id: p.id,
        name: p.name || `Oyuncu-${p.id.slice(-4)}`, // İsim yoksa otomatik isim göster
        ready: p.ready,
        color: p.color,
        spectator: p.spectator || false
    }));
}

function broadcastPlayers() {
    broadcast({ type: 'players', players: getPublicPlayers() });
}

function resetReadiness() {
    players.forEach((p) => {
        p.ready = false;
    });
    broadcastPlayers();
}

function saveCard(cardId, cardNumbers, ownerName) {
    const filePath = 'otherClientsCards.json';
    let cardsData = {};
    if (fs.existsSync(filePath)) {
        const fileContent = fs.readFileSync(filePath, 'utf8');
        if (fileContent) {
            cardsData = JSON.parse(fileContent);
        }
    }
    cardsData[cardId] = { cardNumbers, ownerName };
    fs.writeFileSync(filePath, JSON.stringify(cardsData, null, 2));
}

function removeCard(cardId) {
    const filePath = 'otherClientsCards.json';
    if (fs.existsSync(filePath)) {
        const cardsData = JSON.parse(fs.readFileSync(filePath));
        delete cardsData[cardId];
        fs.writeFileSync(filePath, JSON.stringify(cardsData, null, 2));
    }
}

function saveSelectedCards(selectedCards) {
    const filePath = 'otherClientsCards.json';
    let cardsData = {};
    selectedCards.forEach(card => {
        cardsData[card.cardId] = { cardNumbers: card.cardNumbers, ownerName: card.ownerName };
    });
    fs.writeFileSync(filePath, JSON.stringify(cardsData, null, 2));
}

function resetOtherClientsCards() {
    const filePath = 'otherClientsCards.json';
    fs.writeFileSync(filePath, JSON.stringify({}, null, 2));
}

const PORT = process.env.PORT || 3000;
const HOST = process.env.HOST || '0.0.0.0';

server.listen(PORT, HOST, () => {
    console.log(`Server is listening on ${HOST}:${PORT}`);
    if (process.env.NODE_ENV !== 'production') {
        open(`http://localhost:${PORT}`);
    }
});
