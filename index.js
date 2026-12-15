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

// 2A. SERVICIO CATÁLOGO: Listar categorías
app.get('/api/v1/categorias', async (req, res) => {
    try {
        const [categorias] = await db.query('SELECT * FROM categorias ORDER BY nombre ASC');
        res.json(categorias);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// 2B. SERVICIO CATÁLOGO: Consultar productos (con filtro opcional ?categoriaId=)
app.get('/api/v1/productos', async (req, res) => {
    const { categoriaId } = req.query;
    try {
        let sql = `SELECT p.id, p.categoria_id, c.nombre AS categoria, p.nombre, p.marca, p.presentacion, p.precio, p.stock 
                   FROM productos p JOIN categorias c ON p.categoria_id = c.id`;
        const params = [];

        if (categoriaId) {
            sql += ' WHERE p.categoria_id = ?';
            params.push(categoriaId);
        }

        const [productos] = await db.query(sql, params);
        res.json(productos);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// 2C. SERVICIO CATÁLOGO: Consultar detalle de un producto por ID
app.get('/api/v1/productos/:id', async (req, res) => {
    try {
        const [productos] = await db.query(
            `SELECT p.id, p.categoria_id, c.nombre AS categoria, p.nombre, p.marca, p.presentacion, p.precio, p.stock 
             FROM productos p JOIN categorias c ON p.categoria_id = c.id
             WHERE p.id = ?`,
            [req.params.id]
        );
        if (productos.length === 0) return res.status(404).json({ error: 'Producto no encontrado' });
        res.json(productos[0]);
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

// 4A. SERVICIO HISTORIAL: Consultar historial de pedidos del cliente
app.get('/api/v1/pedidos', verificarToken, async (req, res) => {
    try {
        const [pedidos] = await db.query('SELECT * FROM pedidos WHERE cliente_id = ? ORDER BY fecha DESC', [req.usuario.id]);
        res.json(pedidos);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// 4B. SERVICIO HISTORIAL: Consultar detalle de un pedido propio por ID
app.get('/api/v1/pedidos/:id', verificarToken, async (req, res) => {
    try {
        const [pedidos] = await db.query(
            'SELECT * FROM pedidos WHERE id = ? AND cliente_id = ?',
            [req.params.id, req.usuario.id]
        );
        if (pedidos.length === 0) return res.status(404).json({ error: 'Pedido no encontrado' });

        const [detalles] = await db.query(
            `SELECT dp.id, dp.producto_id, p.nombre, p.presentacion, dp.cantidad, dp.precio_unitario,
                    (dp.cantidad * dp.precio_unitario) AS subtotal
             FROM detalle_pedido dp
             JOIN productos p ON dp.producto_id = p.id
             WHERE dp.pedido_id = ?`,
            [req.params.id]
        );

        res.json({ ...pedidos[0], items: detalles });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// 5. SERVICIO AJUSTES: Cancelar pedido pendiente y devolver stock (Transacción ACID)
const cancelarPedidoHandler = async (req, res) => {
    const conn = await db.getConnection();
    try {
        await conn.beginTransaction();

        const [pedidos] = await conn.query(
            'SELECT * FROM pedidos WHERE id = ? AND cliente_id = ? FOR UPDATE',
            [req.params.id, req.usuario.id]
        );
        if (pedidos.length === 0) throw { status: 404, msg: 'Pedido no encontrado' };

        const pedido = pedidos[0];
        const columnaEstado = Object.prototype.hasOwnProperty.call(pedido, 'estatus') ? 'estatus' : 'estado';
        const estadoActual = (pedido[columnaEstado] || '').toLowerCase();

        if (estadoActual && estadoActual !== 'pendiente' && estadoActual !== 'confirmado') {
            throw { status: 409, msg: `El pedido no se puede cancelar porque está en estado: ${pedido[columnaEstado]}` };
        }

        // Devolver stock de cada producto del pedido
        const [detalles] = await conn.query('SELECT producto_id, cantidad FROM detalle_pedido WHERE pedido_id = ?', [req.params.id]);
        for (const item of detalles) {
            await conn.query('UPDATE productos SET stock = stock + ? WHERE id = ?', [item.cantidad, item.producto_id]);
        }

        // Actualizar estado a cancelado si existe la columna en la tabla
        if (Object.prototype.hasOwnProperty.call(pedido, columnaEstado)) {
            await conn.query(`UPDATE pedidos SET ${columnaEstado} = 'cancelado' WHERE id = ?`, [req.params.id]);
        }

        await conn.commit();
        res.json({ mensaje: 'Pedido cancelado y stock restaurado', pedido_id: Number(req.params.id) });
    } catch (error) {
        await conn.rollback();
        res.status(error.status || 500).json({ error: error.msg || error.message });
    } finally {
        conn.release();
    }
};

app.patch('/api/v1/pedidos/:id', verificarToken, cancelarPedidoHandler);
app.delete('/api/v1/pedidos/:id/reserva', verificarToken, cancelarPedidoHandler);

const PORT = process.env.PORT || 3000;
app.listen(PORT, '0.0.0.0', () => {
    console.log(`Servidor corriendo en http://0.0.0.0:${PORT}`);
});