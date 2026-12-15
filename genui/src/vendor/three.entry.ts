// three.js for the widget sandbox: `await genui.lib('three')`.
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

const g = globalThis as any;
g.GenUILib = { ...g.GenUILib, three: { THREE, OrbitControls, GLTFLoader, RoomEnvironment } };
