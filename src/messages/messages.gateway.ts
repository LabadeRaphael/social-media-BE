import {
    WebSocketGateway,
    WebSocketServer,
    SubscribeMessage,
    OnGatewayConnection,
    OnGatewayDisconnect,
    MessageBody,
    ConnectedSocket,
} from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import { MessageService } from './messages.service';
import { JwtService } from '@nestjs/jwt';
import * as cookie from 'cookie';
import { NotFoundException } from '@nestjs/common';
@WebSocketGateway({
    cors: {
       origin: process.env.NODE_ENV === 'production'
        ? 'https://nestfinity-chat-app.vercel.app'
        : 'http://localhost:3000',
        credentials: true, // ✅ allow cookies
    },
})
export class MessageGateway implements OnGatewayConnection, OnGatewayDisconnect {
    @WebSocketServer()
    server: Server;

    // Map userId <-> socketId
    private onlineUsers = new Map<string, string>();
    private lastPing = new Map<string, number>();
    constructor(
        private readonly messageService: MessageService,
        private readonly jwtService: JwtService, // ✅ use existing JwtService
    ) {
        setInterval(() => {
            const now = Date.now();
            const timeout = 30000; // 30 seconds of inactivity = offline

            for (const [userId, last] of this.lastPing.entries()) {
                if (now - last > timeout) {
                    console.log("PassBoundary");

                    // Remove user
                    this.onlineUsers.delete(userId);
                    this.lastPing.delete(userId);
                }
            }

            // Emit updated online users list to all clients
            this.server.emit('online_users', Array.from(this.onlineUsers.keys()));
        }, 10000); // run every 10 seconds

    }

    /**
     * Called when a client connects
     */
    async handleConnection(socket: Socket) {
        console.log("🔥 Client trying to connect...");
        try {
            // ✅ 1. Get token from handshake
            const cookies = cookie.parse(socket.handshake.headers.cookie || '');
            const token = cookies['accessToken']; // use your cookie name here
            console.log("web socket", token);

            if (!token) {
                console.log('❌ No token provided');
                socket.disconnect();
                return;
            }

            // ✅ 2. Verify token using same secret as HTTP JWT
            const payload = await this.jwtService.verifyAsync(token, {
                secret: process.env.JWT_SECRET, // ensure same secret as used in your AuthModule
            });

            // ✅ 3. Extract userId from payload
            const userId = payload.sub;

            // ✅ 4. Store mapping
            this.onlineUsers.set(userId, socket.id);
            (socket as any).userId = userId; // attach userId to socket for reuse
            this.lastPing.set(userId, Date.now());
            console.log(this.lastPing);

            console.log("✅ Connected users:", Array.from(this.onlineUsers.keys()));

            // ✅ Always emit the full updated list
            this.server.emit('online_users', Array.from(this.onlineUsers.keys()));

            // ✅ Also send current list only to the newly connected user
            socket.emit('online_users', Array.from(this.onlineUsers.keys()));

        } catch (err) {
            console.log('❌ Invalid token or connection refused', err.message);
            socket.disconnect();
        }
    }

    /**
     * Called when a client disconnects
     */
    handleDisconnect(socket: Socket) {
        const userId = (socket as any).userId;
        if (userId) {
            this.onlineUsers.delete(userId);
            console.log("👋 User disconnected:", userId);
            console.log("✅ Remaining users:", Array.from(this.onlineUsers.keys()));

            // ✅ Emit same consistent list again to everyone
            this.server.emit('online_users', Array.from(this.onlineUsers.keys()));

        }
    }
    @SubscribeMessage('heartbeat')
    handleHeartbeat(socket: Socket) {
        const userId = (socket as any).userId;
        if (userId) {
            this.lastPing.set(userId, Date.now()); // 🔹 update lastPing
        }
    }

    @SubscribeMessage('send_message')
    async handleMessage(
        @MessageBody()
        data: {
            text?: string;
            conversationId: string;
            type?: 'TEXT' | 'VOICE' | 'DOCUMENT';
            mediaUrl?: string | null;
            duration?: number | null;
            fileName?: string | null;
            fileSize?: number | null;
            fileType?: string | null;
        },
        @ConnectedSocket() socket: Socket,
    ) {
        // 1. Get the authenticated user from JWT
        const senderId = (socket as any).userId;

        if (!senderId) {
            return socket.emit('error', 'Unauthorized');
        }

        // 2. Validate conversation ID
        if (!data?.conversationId) {
            return socket.emit(
                'error',
                'Conversation ID is required',
            );
        }

        // 3. Check message authorization
        const result = await this.messageService.canSendMessage(
            data.conversationId,
            senderId,
        );

        if (!result.allowed) {
            return socket.emit(
                'message_blocked',
                result.reason,
            );
        }

        // 4. Determine message type
        const type = data.type ?? 'TEXT';

        // 5. Create the message through the service
        const message = await this.messageService.sendMessage(
            {
                text: data.text ?? null,
                type,
                conversationId: data.conversationId,
                mediaUrl: data.mediaUrl ?? null,
                duration: data.duration ?? null,
                fileName: data.fileName ?? null,
                fileSize: data.fileSize ?? null,
                fileType: data.fileType ?? null,
            },
            senderId,
        );

        // 6. Get the receiver from the authorization result
        const receiverId = result.receiver?.id;
        if (!receiverId) {
           throw new NotFoundException('Receiver not found for message');
        }
        const receiverSocketId =
            this.onlineUsers.get(receiverId);

        // 7. Always send the message back to the sender
        this.server
            .to(socket.id)
            .emit('receive_message', message);

        // 8. Send to receiver if online
        if (receiverSocketId) {
            this.server
                .to(receiverSocketId)
                .emit('receive_message', message);

            console.log(
                `📨 Message sent from ${senderId} to ${receiverId}`,
            );
        } else {
            console.log(
                `⚠️ Receiver ${receiverId} is offline. Message saved.`,
            );
        }
    }

    @SubscribeMessage('mark_as_read')
    async handleMarkAsRead(
        @MessageBody() conversationId: string,
        @ConnectedSocket() socket: Socket,
    ) {
        const userId = (socket as any).userId;

        // 1. Make sure the socket is authenticated
        if (!userId) {
            return socket.emit('error', 'Unauthorized');
        }

        // 2. Validate conversationId
        if (!conversationId) {
            return socket.emit(
                'error',
                'Conversation ID is required',
            );
        }

        // 3. Check conversation authorization
        const isParticipant =
            await this.messageService.isConversationParticipant(
                conversationId,
                userId,
            );

        if (!isParticipant) {
            return socket.emit(
                'error',
                'You are not a participant in this conversation',
            );
        }

        // 4. Only authorized users can modify read status
        await this.messageService.markMessagesAsRead(
            conversationId,
            userId,
        );

        // 5. Notify the conversation
        this.server.to(conversationId).emit('messages_read', {
            conversationId,
            userId,
        });
    }
    
    @SubscribeMessage('typing')
    async handleTyping(
        @MessageBody() data: { conversationId: string },
        @ConnectedSocket() socket: Socket,
    ) {
        const userId = (socket as any).userId;

        // 1. Make sure the socket is authenticated
        if (!userId) {
            return socket.emit('error', 'Unauthorized');
        }

        // 2. Validate conversationId
        if (!data?.conversationId) {
            return socket.emit('error', 'Conversation ID is required');
        }

        // 3. Check that the authenticated user
        //    belongs to this conversation
        const isParticipant =
            await this.messageService.isConversationParticipant(
                data.conversationId,
                userId,
            );

        if (!isParticipant) {
            return socket.emit(
                'error',
                'You are not a participant in this conversation',
            );
        }

        // 4. Broadcast using the identity obtained
        //    from the authenticated socket
        socket.to(data.conversationId).emit('user_typing', {
            conversationId: data.conversationId,
            senderId: userId,
        });
    }

    @SubscribeMessage('stop_typing')
    async handleStopTyping(
        @MessageBody() data: { conversationId: string },
        @ConnectedSocket() socket: Socket,
    ) {
        const userId = (socket as any).userId;

        // 1. Make sure the socket is authenticated
        if (!userId) {
            return socket.emit('error', 'Unauthorized');
        }

        // 2. Validate conversationId
        if (!data?.conversationId) {
            return socket.emit('error', 'Conversation ID is required');
        }

        // 3. Check that the authenticated user
        //    belongs to this conversation
        const isParticipant =
            await this.messageService.isConversationParticipant(
                data.conversationId,
                userId,
            );

        if (!isParticipant) {
            return socket.emit(
                'error',
                'You are not a participant in this conversation',
            );
        }

        // 4. Use the authenticated user ID
        //    instead of trusting the client
        socket.to(data.conversationId).emit('user_stop_typing', {
            conversationId: data.conversationId,
            senderId: userId,
        });
    }

}
