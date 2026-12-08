const express = require('express');
const cors = require('cors');
const jwt = require('jsonwebtoken');
const db = require('./db');
require('dotenv').config();

const app = express();
app.use(cors());
app.use(express.json());

// Middleware de autenticación (Bearer Token)
function verificarToken(req, res, next) {
    const authHeader = req.headers['authorization'];
    const token = authHeader && authHeader.split(' ')[1];
    if (!token) return res.status(401).json({ error: 'Token requerido' });

    jwt.verify(token, process.env.JWT_SECRET, (err, usuario) => {
        if (err) return res.status(403).json({ error: 'Token inválido' });
        req.usuario = usuario;
        next();
    });
}

// 1. SERVICIO ACCESO: Login
app.post('/api/v1/auth/login', async (req, res) => {
    const { email, password } = req.body;
    try {
        const [rows] = await db.query('SELECT * FROM clientes WHERE email = ?', [email]);
        if (rows.length === 0 || rows[0].password_hash !== password) {
            return res.status(401).json({ error: 'Credenciales incorrectas' });
        }
        const cliente = rows[0];
        const token = jwt.sign({ id: cliente.id, email: cliente.email }, process.env.JWT_SECRET, { expiresIn: '8h' });
        res.json({ mensaje: 'Acceso exitoso', token, comercio: cliente.nombre_comercio });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// 2. SERVICIO CATÁLOGO: Consultar productos
app.get('/api/v1/productos', async (req, res) => {
    try {
        const [productos] = await db.query(
            `SELECT p.id, c.nombre AS categoria, p.nombre, p.marca, p.presentacion, p.precio, p.stock 
             FROM productos p JOIN categorias c ON p.categoria_id = c.id`
        );
        res.json(productos);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// 3. SERVICIO PEDIDOS: Confirmar pedido con transacción ACID y validación de stock
app.post('/api/v1/pedidos', verificarToken, async (req, res) => {
    const { items } = req.body; // Ej: [{ "producto_id": 1, "cantidad": 2 }]
    if (!items || items.length === 0) return res.status(400).json({ error: 'El carrito está vacío' });

    const conn = await db.getConnection();
    try {
        await conn.beginTransaction();
        let total = 0;

        // Validar stock y calcular total en servidor
        for (const item of items) {
            const [prod] = await conn.query('SELECT nombre, precio, stock FROM productos WHERE id = ? FOR UPDATE', [item.producto_id]);
            if (prod.length === 0) throw { status: 404, msg: `Producto ${item.producto_id} no existe` };
            if (item.cantidad <= 0) throw { status: 400, msg: 'Cantidad debe ser mayor a 0' };
            if (prod[0].stock < item.cantidad) {
                throw { status: 409, msg: `Stock insuficiente para ${prod[0].nombre}. Disponible: ${prod[0].stock}` };
            }
            total += prod[0].precio * item.cantidad;
            item.precio_unitario = prod[0].precio;
        }

        // Crear pedido y descontar inventario
        const [pedidoResult] = await conn.query('INSERT INTO pedidos (cliente_id, total) VALUES (?, ?)', [req.usuario.id, total]);
        const pedidoId = pedidoResult.insertId;

        for (const item of items) {
            await conn.query(
                'INSERT INTO detalle_pedido (pedido_id, producto_id, cantidad, precio_unitario) VALUES (?, ?, ?, ?)',
                [pedidoId, item.producto_id, item.cantidad, item.precio_unitario]
            );
            await conn.query('UPDATE productos SET stock = stock - ? WHERE id = ?', [item.cantidad, item.producto_id]);
        }

        await conn.commit();
        res.status(201).json({ mensaje: 'Pedido confirmado', pedido_id: pedidoId, total });
    } catch (error) {
        await conn.rollback();
        res.status(error.status || 500).json({ error: error.msg || error.message });
    } finally {
        conn.release();
    }
});

// 4. SERVICIO PEDIDOS: Consultar historial del cliente
app.get('/api/v1/pedidos', verificarToken, async (req, res) => {
    try {
        const [pedidos] = await db.query('SELECT * FROM pedidos WHERE cliente_id = ? ORDER BY fecha DESC', [req.usuario.id]);
        res.json(pedidos);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.listen(process.env.PORT, () => {
    console.log(`Servidor corriendo en http://localhost:${process.env.PORT}`);
});